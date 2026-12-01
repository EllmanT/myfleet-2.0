const Job = require("../../model/job");
const Deliverer = require("../../model/deliverer");
const Contractor = require("../../model/contractor");
const Driver = require("../../model/driver");
const Vehicle = require("../../model/vehicle");
const ContractorStats = require("../../model/contractorStats");
const ErrorHandler = require("../../utils/ErrorHandler");
const mongoose = require("mongoose");
const Customer = require("../../model/customer");
const {
  asNumber,
  roundMoney,
  applyJobDeltas,
  buildJobSnapshot,
} = require("./jobStatsSync");

const sessionOpts = (session) => (session ? { session } : {});

function groupIdsBy(jobs, field) {
  const groups = new Map();
  jobs.forEach((job) => {
    const key = String(job[field]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job._id);
  });
  return groups;
}

function addToSetOps(groups, field = "job_ids") {
  return [...groups.entries()].map(([id, jobIds]) => ({
    updateOne: {
      filter: { _id: id },
      update: { $addToSet: { [field]: { $each: jobIds } } },
    },
  }));
}

/**
 * Inserts job legs and updates every table that references jobs, with a
 * fixed number of round-trips regardless of how many legs there are:
 * one insertMany, one $addToSet per referencing collection, and one
 * load+save per affected stats document.
 *
 * Does not touch contractor.lastOrder — callers own job numbering.
 *
 * @param {object[]} payloads  job fields (jobNumber, from, customer, ...)
 * @param {object} context     { companyId, session }
 * @returns {Promise<object[]>} the created Job documents
 */
async function bulkCreateJobs(payloads, { companyId, session = null, timer = null }) {
  if (!payloads.length) return [];
  const mark = (label) => timer && timer.mark(label);

  const idsOf = (field) => [...new Set(payloads.map((p) => String(p[field])))];
  const contractorIds = idsOf("contractorId");
  const vehicleIds = idsOf("vehicleId");
  const driverIds = idsOf("driverId");

  // Every referenced record must belong to the caller's company (not merely exist).
  // One query per collection (not per record): a big import references hundreds
  // of places, and a round-trip each exceeded the serverless time limit.
  const customerIds = [...new Set(payloads.flatMap((p) => [p.customer, p.from]).filter(Boolean).map(String))];
  const owner = await Deliverer.findById(companyId)
    .select("customer_ids contractor_ids vehicle_ids driver_ids")
    .session(session)
    .lean();
  if (!owner) throw new ErrorHandler("Deliverer not found", 404);
  const mustOwn = [
    [Contractor, "contractor_ids", contractorIds],
    [Vehicle, "vehicle_ids", vehicleIds],
    [Driver, "driver_ids", driverIds],
    [Customer, "customer_ids", customerIds],
  ];
  await Promise.all(
    mustOwn.map(async ([Model, field, ids]) => {
      if (ids.some((id) => !mongoose.isValidObjectId(id))) {
        throw new ErrorHandler("Invalid contractor, vehicle, driver or customer for job", 400);
      }
      const docs = await Model.find({ _id: { $in: ids } })
        .select("tenantId")
        .session(session)
        .lean();
      const listed = new Set((owner[field] || []).map(String));
      const found = new Map(docs.map((d) => [String(d._id), d]));
      const ok = ids.every((id) => {
        const doc = found.get(id);
        if (!doc) return false;
        if (doc.tenantId != null) return String(doc.tenantId) === String(companyId);
        return listed.has(id); // not yet stamped: fall back to the company's own list
      });
      if (!ok) {
        throw new ErrorHandler("Invalid contractor, vehicle, driver or customer for job", 400);
      }
    })
  );

  const [deliverer, contractors, vehicleCount, driverCount] = await Promise.all([
    Deliverer.findById(companyId)
      .select("customer_ids contractor_ids")
      .session(session)
      .lean(),
    Contractor.find({ _id: { $in: contractorIds } })
      .select("companyName")
      .session(session)
      .lean(),
    Vehicle.countDocuments({ _id: { $in: vehicleIds } }).session(session),
    Driver.countDocuments({ _id: { $in: driverIds } }).session(session),
  ]);
  mark("reads");

  if (!deliverer) {
    throw new ErrorHandler("Deliverer not found", 404);
  }
  if (
    contractors.length !== contractorIds.length ||
    vehicleCount !== vehicleIds.length ||
    driverCount !== driverIds.length
  ) {
    throw new ErrorHandler("Invalid contractor, vehicle, or driver for job", 400);
  }

  const docs = payloads.map(
    (payload) =>
      new Job({
        ...payload,
        // Always the caller's company, even if the payload names another.
        tenantId: companyId,
        distance: asNumber(payload.distance),
        cost: roundMoney(payload.cost),
      })
  );
  const created = await Job.insertMany(docs, sessionOpts(session));
  const jobIds = created.map((job) => job._id);
  mark("insert");

  await Promise.all([
    Deliverer.updateOne(
      { _id: companyId },
      { $addToSet: { job_ids: { $each: jobIds } } },
      sessionOpts(session)
    ),
    Driver.bulkWrite(addToSetOps(groupIdsBy(created, "driverId")), sessionOpts(session)),
    Vehicle.bulkWrite(addToSetOps(groupIdsBy(created, "vehicleId")), sessionOpts(session)),
    Contractor.bulkWrite(
      addToSetOps(groupIdsBy(created, "contractorId")),
      sessionOpts(session)
    ),
  ]);
  mark("jobIds");

  const contractorNames = new Map(
    contractors.map((c) => [String(c._id), c.companyName])
  );
  const snapshots = created.map((job) =>
    buildJobSnapshot({ job, contractorName: contractorNames.get(String(job.contractorId)) })
  );

  await applyJobDeltas(snapshots, 1, {
    companyId,
    totalCustomers: (deliverer.customer_ids || []).length,
    totalContractors: (deliverer.contractor_ids || []).length,
    session,
  });
  mark("stats");

  // applyJobDeltas guarantees these ContractorStats docs exist.
  const statsGroups = new Map();
  snapshots.forEach((snapshot, index) => {
    const key = `${snapshot.contractorId}|${snapshot.year}`;
    if (!statsGroups.has(key)) {
      statsGroups.set(key, { snapshot, jobIds: [] });
    }
    statsGroups.get(key).jobIds.push(created[index]._id);
  });
  await ContractorStats.bulkWrite(
    [...statsGroups.values()].map(({ snapshot, jobIds: ids }) => ({
      updateOne: {
        filter: {
          contractorId: String(snapshot.contractorId),
          delivererId: String(companyId),
          year: snapshot.year,
        },
        update: { $addToSet: { job_ids: { $each: ids } } },
      },
    })),
    sessionOpts(session)
  );
  mark("statsJobIds");

  return created;
}

module.exports = { bulkCreateJobs };
