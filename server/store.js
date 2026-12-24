import { insertUserBatch, listUserBatches, updateUserBatch } from './db.js'

export async function appendBatch(userId, batch) {
  return insertUserBatch(userId, batch)
}

export async function saveBatch(userId, batch) {
  return updateUserBatch(userId, batch)
}

export async function listBatches(userId, limit = 20) {
  return listUserBatches(userId, limit)
}
