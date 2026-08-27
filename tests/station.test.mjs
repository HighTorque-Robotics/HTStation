import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHTStation } from "../apps/api/src/server.mjs";

const withStation = async (callback) => {
  const root = await mkdtemp(join(tmpdir(), "htstation-delete-station-"));
  const app = await createHTStation({ dataFile: join(root, "state.json"), dataRoot: join(root, "data"), recoverInterrupted: false, adapterOptions: { collectionTickMs: 5 } });
  try {
    return await callback(app);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
};

test("没有历史任务的工位可以物理删除", async () => withStation(async ({ service }) => {
  await service.registerStation({ stationId: "ST-DELETE", name: "待删除工位", capabilities: ["robotwin.collection"] });
  const result = await service.deleteStation("ST-DELETE", "admin");
  assert.equal(result.mode, "deleted");
  assert.equal(service.listStations().some((station) => station.id === "ST-DELETE"), false);
}));

test("执行中的工位不能删除，有历史数据的工位会安全停用", async () => withStation(async ({ service }) => {
  const registration = await service.registerStation({ stationId: "ST-HISTORY", name: "历史工位", capabilities: ["robotwin.collection"] });
  await service.heartbeat("ST-HISTORY", { load: 0 }, registration.agentToken);
  const job = await service.createCollection({
    name: "历史任务",
    stationId: "ST-HISTORY",
    spec: { taskName: "move_pillbottle_pad", taskConfig: "move_pillbottle_pad_panthera_single", gpuId: 0, episodeCount: 3 },
  });
  await assert.rejects(() => service.deleteStation("ST-HISTORY"), (error) => error.code === "STATION_OCCUPIED");
  await service.stopJob(job.id);
  const result = await service.deleteStation("ST-HISTORY");
  assert.equal(result.mode, "disabled");
  assert.equal(service.listStations().some((station) => station.id === "ST-HISTORY"), false);
  assert.equal(service.listJobs({ stationId: "ST-HISTORY" }).length, 1);
}));
