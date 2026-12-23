import { insertUserBatch, listUserBatches } from './db.js'

export async function appendBatch(userId, batch) {
  return insertUserBatch(userId, batch)
}

export async function listBatches(userId, limit = 20) {
  return listUserBatches(userId, limit)
}
