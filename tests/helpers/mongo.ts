import { MongoMemoryServer } from "mongodb-memory-server";
import { connectDatabase, type Database } from "../../src/database/db.ts";

let server: MongoMemoryServer | null = null;
let n = 0;

/** Real mongod (downloaded once by mongodb-memory-server), fresh database per call. */
export async function testDb(): Promise<Database> {
  server ??= await MongoMemoryServer.create();
  return connectDatabase(server.getUri(), `t${process.pid}_${n++}`);
}

export async function stopTestMongo() {
  await server?.stop();
  server = null;
}
