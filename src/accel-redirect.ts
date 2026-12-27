/** Hand store hits to nginx with X-Accel-Redirect instead of streaming them. */

import config from 'config'

import {KoaContext, UploadStoreName} from './common'
import {parseBool} from './utils'

export type StoreName = 'proxy_store' | UploadStoreName

/** Set by nginx on proxied requests; requests without it are always streamed. */
const CAPABLE_HEADER = 'X-Accel-Capable'

const enabled = config.has('accel_redirect.enabled') && parseBool(config.get('accel_redirect.enabled'))
const prefix = config.has('accel_redirect.prefix')
    ? (config.get('accel_redirect.prefix') as string).replace(/\/+$/, '')
    : '/_store'

// only fs stores have a file nginx can open
const accelStores = new Set((['proxy_store', 'upload_store', 'pre_fork_upload_store'] as StoreName[])
    .filter((name) => config.has(name) && config.get(`${ name }.type`) === 'fs'))

/**
 * Answer a store hit with an empty 200 carrying `X-Accel-Redirect: <prefix>/<store>/<key>`,
 * when redirects are enabled, `store` is an fs store and the request came through nginx.
 * The caller sets `Content-Type` and `Cache-Control` first. Returns false, leaving the
 * response untouched, when the body has to be streamed instead.
 */
export function accelRedirect(ctx: KoaContext, store: StoreName, keyName: string): boolean {
    if (!enabled || !accelStores.has(store) || ctx.get(CAPABLE_HEADER) !== '1') {
        return false
    }
    ctx.tag({served: 'accel'})
    ctx.set('X-Accel-Redirect', `${ prefix }/${ store }/${ keyName }`)
    ctx.status = 200
    ctx.body = ''
    return true
}
