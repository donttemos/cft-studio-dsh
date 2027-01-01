import fs from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_STATE, STATE_SCHEMA_VERSION } from './constants.js'
import { deepClone, nowIso, readJsonFileSync, withFileLock, writeJsonAtomicSync } from './utils.js'

function normalizeState(raw) {
  const base = deepClone(DEFAULT_STATE)
  if (!raw || typeof raw !== 'object') return base
  return {
    ...base,
    ...raw,
    schemaVersion: STATE_SCHEMA_VERSION,
    settings: { ...base.settings, ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}) },
    tunnels: Array.isArray(raw.tunnels) ? raw.tunnels : [],
    mappings: Array.isArray(raw.mappings) ? raw.mappings : [],
    quickTunnels: Array.isArray(raw.quickTunnels) ? raw.quickTunnels : [],
  }
}

export class StateStore {
  constructor({ dataDir }) {
    if (!dataDir) throw new Error('StateStore 需要 dataDir')
    this.dataDir = dataDir
    this.stateFile = join(dataDir, 'state.json')
    this.lockDir = join(dataDir, 'locks', 'state.lock')
    this.lastGood = normalizeState(null)
    fs.mkdirSync(dataDir, { recursive: true })
    if (!fs.existsSync(this.stateFile)) {
      // Best-effort initial creation under lock so concurrent starters don't clobber.
      void this.mutate(draft => { draft.schemaVersion = STATE_SCHEMA_VERSION }).catch(() => {})
    }
  }

  getState() {
    const raw = readJsonFileSync(this.stateFile, null)
    if (raw && typeof raw === 'object') {
      this.lastGood = normalizeState(raw)
      return deepClone(this.lastGood)
    }
    // Re-check disk once synchronously after a tiny settle in case another writer was mid-rename.
    const retry = readJsonFileSync(this.stateFile, null)
    if (retry && typeof retry === 'object') {
      this.lastGood = normalizeState(retry)
      return deepClone(this.lastGood)
    }
    return deepClone(this.lastGood)
  }

  async mutate(mutator) {
    if (typeof mutator !== 'function') throw new Error('mutate 需要同步回调函数')
    return withFileLock(this.lockDir, async () => {
      const current = normalizeState(readJsonFileSync(this.stateFile, null) || this.lastGood)
      const draft = deepClone(current)
      const result = mutator(draft)
      if (result && typeof result.then === 'function') {
        throw new Error('StateStore.mutate 回调必须是同步函数')
      }
      draft.schemaVersion = STATE_SCHEMA_VERSION
      draft.revision = Number(current.revision || 0) + 1
      draft.updatedAt = nowIso()
      writeJsonAtomicSync(this.stateFile, draft)
      this.lastGood = draft
      return result !== undefined ? deepClone(result) : deepClone(draft)
    }, { staleMs: 30000, timeoutMs: 15000 })
  }

  getSettings() {
    return this.getState().settings
  }

  /**
   * Strict fresh read for write paths: throws when state.json exists on disk but
   * cannot be parsed, instead of silently falling back to stale in-memory state.
   */
  getFreshOrThrow() {
    if (!fs.existsSync(this.stateFile)) return this.getState()
    const raw = readJsonFileSync(this.stateFile, null)
    if (!raw || typeof raw !== 'object') {
      throw new Error(`状态文件读取/解析失败（拒绝用过期内存副本覆盖）：${this.stateFile}`)
    }
    this.lastGood = normalizeState(raw)
    return deepClone(this.lastGood)
  }
}
