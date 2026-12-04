/** Negative cache of proxy sources whose fetch failed, keyed by origKey. */

import {ensureRedis} from './common'
import {logger} from './logger'

/** A remembered fetch failure. */
export interface FetchFailure {
    /** Name of the APIError code the fetch failed with. */
    code: string
    /** HTTP status of a non-2xx source answer. */
    sourceStatus?: number
    /** Whether a retry is expected to fail the same way. */
    deterministic: boolean
}

export interface LiveFetchFailure extends FetchFailure {
    /** Whole seconds left before the marker expires. */
    remainingS: number
}

interface StoredFetchFailure extends FetchFailure {
    ttlS: number
    expiresAt: number
}

const REDIS_PREFIX = 'fetchfail:'

// with redis absent or failing, each worker keeps its own markers, bounded so
// that a stream of distinct dead sources cannot grow it without limit
const MEMORY_MAX_ENTRIES = 10000
const memory = new Map<string, StoredFetchFailure>()

function memorySet(key: string, value: StoredFetchFailure) {
    memory.delete(key)
    memory.set(key, value)
    if (memory.size > MEMORY_MAX_ENTRIES) {
        memory.delete(memory.keys().next().value!)
    }
}

function memoryGet(key: string): StoredFetchFailure | undefined {
    const value = memory.get(key)
    if (value) {
        memory.delete(key)
        if (value.expiresAt > Date.now()) {
            memory.set(key, value)
            return value
        }
    }
    return undefined
}

function live(stored: StoredFetchFailure): LiveFetchFailure {
    const {ttlS, expiresAt, ...failure} = stored
    // never above the TTL the marker was written with, whatever the clocks of
    // the workers sharing redis say
    const remainingS = Math.min(ttlS, Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)))
    return {...failure, remainingS}
}

/** Remember a failure of origKey for ttlS seconds; 0 records nothing. */
export async function recordFetchFailure(origKey: string, failure: FetchFailure, ttlS: number) {
    if (ttlS <= 0) {
        return
    }
    const stored: StoredFetchFailure = {...failure, ttlS, expiresAt: Date.now() + ttlS * 1000}
    const client = await ensureRedis()
    if (client) {
        try {
            await client.set(REDIS_PREFIX + origKey, JSON.stringify(stored), {EX: ttlS})
            return
        } catch (error) {
            logger.warn(error, 'unable to record fetch failure of %s in redis, keeping it in memory', origKey)
        }
    }
    memorySet(origKey, stored)
}

/** The live failure marker of origKey, undefined when there is none. */
export async function getFetchFailure(origKey: string): Promise<LiveFetchFailure | undefined> {
    const client = await ensureRedis()
    if (client) {
        try {
            const value = await client.get(REDIS_PREFIX + origKey)
            return value ? live(JSON.parse(value)) : undefined
        } catch (error) {
            logger.warn(error, 'unable to read fetch failure of %s from redis, using memory', origKey)
        }
    }
    const stored = memoryGet(origKey)
    return stored ? live(stored) : undefined
}

/** Forget any failure of origKey. */
export async function clearFetchFailure(origKey: string) {
    memory.delete(origKey)
    const client = await ensureRedis()
    if (client) {
        try {
            await client.del(REDIS_PREFIX + origKey)
        } catch (error) {
            logger.warn(error, 'unable to clear fetch failure of %s in redis', origKey)
        }
    }
}
