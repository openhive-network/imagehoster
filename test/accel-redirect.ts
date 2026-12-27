import 'mocha'
import assert from 'assert'
import {ChildProcess, spawn} from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import * as multihash from 'multihashes'
import needle from 'needle'
import * as os from 'os'
import * as path from 'path'
import sharp from 'sharp'
import {URL} from 'url'

import {base58Enc} from './../src/utils'

const fixture = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))

/** `node src/app.ts` with fs stores in temp dirs, its request logs collected. */
class Service {
    readonly dirs: {[store: string]: string} = {}
    readonly records: any[] = []
    private child: ChildProcess

    constructor(readonly port: number, env: {[k: string]: string}, nodeConfig: any) {
        const conf: any = {...nodeConfig}
        for (const store of ['proxy_store', 'upload_store', 'pre_fork_upload_store']) {
            if (!conf[store]) {
                this.dirs[store] = fs.mkdtempSync(path.join(os.tmpdir(), `imagehoster-accel-${ store }-`))
                conf[store] = {type: 'fs', path: this.dirs[store]}
            }
        }
        this.child = spawn(process.execPath, ['-r', 'ts-node/register', 'src/app.ts'], {
            cwd: path.resolve(__dirname, '..'),
            env: {
                ...process.env,
                NODE_ENV: 'test',
                TS_NODE_TRANSPILE_ONLY: 'true',
                LOG_LEVEL: 'info',
                PORT: String(port),
                NUM_WORKERS: '1',
                NODE_CONFIG: JSON.stringify(conf),
                ...env
            },
            stdio: ['ignore', 'pipe', 'inherit']
        })
        let buffer = ''
        this.child.stdout!.on('data', (chunk: Buffer) => {
            const lines = (buffer + chunk.toString()).split('\n')
            buffer = lines.pop()!
            for (const line of lines) {
                try {
                    this.records.push(JSON.parse(line))
                } catch (error) {
                    continue
                }
            }
        })
    }

    async start() {
        await this.waitFor(`listening on port ${ this.port }`, (r) => r.msg === `listening on port ${ this.port }`)
    }

    async waitFor(description: string, match: (record: any) => boolean) {
        const deadline = Date.now() + 30000
        while (!this.records.some(match)) {
            assert(this.child.exitCode === null && Date.now() < deadline, `service: ${ description }`)
            await new Promise((resolve) => setTimeout(resolve, 50))
        }
        return this.records.find(match)
    }

    stop() {
        this.child.kill('SIGKILL')
        for (const dir of Object.values(this.dirs)) {
            fs.rmSync(dir, {recursive: true, force: true})
        }
    }

    store(store: string, key: string, data: Buffer) {
        const file = path.join(this.dirs[store], key)
        fs.mkdirSync(path.dirname(file), {recursive: true})
        fs.writeFileSync(file, data)
    }

    get(pathAndQuery: string, headers: {[k: string]: string} = {}) {
        return needle('get', `http://localhost:${ this.port }${ pathAndQuery }`, null, {headers, follow_max: 0})
    }

    /** The `response` log line of the request sent with `X-Request-Id: reqId`. */
    responseLog(reqId: string) {
        return this.waitFor(`response log of ${ reqId }`, (r) => r.req_id === reqId && r.msg === 'response')
    }
}

function partitioned(hash: string) {
    return `${ hash.slice(-2) }/${ hash }`
}

function urlHash(url: string) {
    const digest = crypto.createHash('sha1').update(new URL(url).toString()).digest()
    return 'U' + multihash.toB58String(multihash.encode(digest, 'sha1'))
}

function uploadHash(data: Buffer) {
    const digest = crypto.createHash('sha256').update('ImageSigningChallenge').update(data).digest()
    return 'D' + multihash.toB58String(multihash.encode(digest, 'sha2-256'))
}

const capable = {'X-Accel-Capable': '1'}

describe('accel redirect', function() {
    this.timeout(60000)

    const basePort = 63240
    const sourcePort = basePort + 9
    const sourceServer = http.createServer((req, res) => {
        res.writeHead(200, {'Content-Length': fixture.length})
        res.end(fixture)
    })

    before((done) => { sourceServer.listen(sourcePort, '127.0.0.1', done) })
    after((done) => { sourceServer.close(() => done()) })

    function sourceUrl(name: string) {
        return `http://localhost:${ sourcePort }/${ name }`
    }

    describe('enabled, fs stores, storage partitioning', function() {
        let service: Service

        before(async function() {
            service = new Service(basePort, {ACCEL_REDIRECT_ENABLED: 'true'}, {storage_partitioning: true})
            await service.start()
        })
        after(() => service.stop())

        it('should redirect a stored proxy variant when the request is from nginx', async function() {
            const url = sourceUrl('variant.jpg')
            const key = `${ partitioned(urlHash(url)) }_100x0`
            service.store('proxy_store', key, fixture)
            const res = await service.get(`/p/${ base58Enc(url) }?mode=fit&width=100`, {...capable, 'X-Request-Id': 'accel-proxy'})
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], `/_store/proxy_store/${ key }`)
            assert.equal(res.headers['content-type'], 'image/jpeg')
            assert.equal(res.headers['cache-control'], 'public,max-age=29030400,immutable')
            assert.equal(res.headers['content-length'], '0')
            assert.equal(res.raw.length, 0)
            assert.equal((await service.responseLog('accel-proxy')).served, 'accel')
        })

        it('should redirect a legacy proxy request to the stored variant', async function() {
            const url = sourceUrl('legacy.jpg')
            const key = `${ partitioned(urlHash(url)) }_100x0`
            service.store('proxy_store', key, fixture)
            const legacy = await service.get(`/100x0/${ url }`, capable)
            assert.equal(legacy.statusCode, 301)
            const res = await service.get(legacy.headers['location'] as string, capable)
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], `/_store/proxy_store/${ key }`)
            assert.equal(res.raw.length, 0)
        })

        it('should stream a stored proxy variant to a request without the header', async function() {
            const url = sourceUrl('streamed.jpg')
            service.store('proxy_store', `${ partitioned(urlHash(url)) }_100x0`, fixture)
            const res = await service.get(`/p/${ base58Enc(url) }?mode=fit&width=100`, {'X-Request-Id': 'accel-streamed'})
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], undefined)
            assert.equal(res.headers['content-type'], 'image/jpeg')
            assert.equal(res.headers['cache-control'], 'public,max-age=29030400,immutable')
            assert(res.raw.equals(fixture), 'stored bytes were not streamed')
            assert.equal((await service.responseLog('accel-streamed')).served, undefined)
        })

        it('should regenerate an empty stored variant instead of redirecting to it', async function() {
            this.slow(2000)
            const url = sourceUrl('empty.jpg')
            const key = `${ partitioned(urlHash(url)) }_100x0`
            service.store('proxy_store', key, Buffer.alloc(0))
            const res = await service.get(`/p/${ base58Enc(url) }?mode=fit&width=100`, capable)
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], undefined)
            assert.equal((await sharp(res.raw).metadata()).width, 100)
            const stored = fs.readFileSync(path.join(service.dirs['proxy_store'], key))
            assert(stored.equals(res.raw), 'stored variant was not regenerated')
        })

        it('should not redirect a fresh resize', async function() {
            this.slow(2000)
            const url = sourceUrl('fresh.jpg')
            const res = await service.get(`/p/${ base58Enc(url) }?mode=fit&width=100`, capable)
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], undefined)
            assert.equal((await sharp(res.raw).metadata()).width, 100)
        })

        it('should redirect a stored encoder profile variant', async function() {
            this.slow(2000)
            const url = sourceUrl('profile.jpg')
            const query = `/p/${ base58Enc(url) }?format=webp&mode=fit&width=100&enc=1`
            const fresh = await service.get(query, capable)
            assert.equal(fresh.statusCode, 200)
            assert.equal(fresh.headers['x-accel-redirect'], undefined)
            const hit = await service.get(query, capable)
            assert.equal(hit.statusCode, 200)
            assert.equal(hit.headers['x-accel-redirect'], `/_store/proxy_store/${ partitioned(urlHash(url)) }_Fit_WEBP1_100`)
            assert.equal(hit.headers['content-type'], 'image/webp')
            assert.equal(hit.raw.length, 0)
        })

        it('should redirect a stored upload when the request is from nginx', async function() {
            const hash = uploadHash(fixture)
            service.store('upload_store', partitioned(hash), fixture)
            const res = await service.get(`/${ hash }/image.jpg`, {...capable, 'X-Request-Id': 'accel-upload'})
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], `/_store/upload_store/${ partitioned(hash) }`)
            assert.equal(res.headers['content-type'], 'image/jpeg')
            assert.equal(res.headers['cache-control'], 'public,max-age=29030400,immutable')
            assert.equal(res.raw.length, 0)
            assert.equal((await service.responseLog('accel-upload')).served, 'accel')
        })

        it('should redirect to the pre-fork store an upload found only there', async function() {
            const data = await sharp({create: {width: 8, height: 8, channels: 3, background: '#102030'}}).png().toBuffer()
            const hash = uploadHash(data)
            service.store('pre_fork_upload_store', partitioned(hash), data)
            const res = await service.get(`/${ hash }/image.png`, capable)
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], `/_store/pre_fork_upload_store/${ partitioned(hash) }`)
            assert.equal(res.headers['content-type'], 'image/png')
            assert.equal(res.raw.length, 0)
        })

        it('should stream a stored upload to a request without the header', async function() {
            const hash = uploadHash(fixture)
            service.store('upload_store', partitioned(hash), fixture)
            const res = await service.get(`/${ hash }`, {'X-Accel-Capable': '0'})
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], undefined)
            assert.equal(res.headers['content-type'], 'image/jpeg')
            assert(res.raw.equals(fixture), 'stored bytes were not streamed')
        })
    })

    describe('enabled, flat keys, custom prefix, memory proxy store', function() {
        let service: Service

        before(async function() {
            service = new Service(basePort + 1, {ACCEL_REDIRECT_ENABLED: 'true', ACCEL_REDIRECT_PREFIX: '/internal/'}, {proxy_store: {type: 'memory'}})
            await service.start()
        })
        after(() => service.stop())

        it('should redirect to the flat key', async function() {
            const hash = uploadHash(fixture)
            service.store('upload_store', hash, fixture)
            const res = await service.get(`/${ hash }`, capable)
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['x-accel-redirect'], `/internal/upload_store/${ hash }`)
            assert.equal(res.raw.length, 0)
        })

        it('should stream hits on a memory store', async function() {
            this.slow(2000)
            const query = `/p/${ base58Enc(sourceUrl('memory.jpg')) }?mode=fit&width=100`
            const fresh = await service.get(query, capable)
            assert.equal(fresh.statusCode, 200)
            const hit = await service.get(query, capable)
            assert.equal(hit.statusCode, 200)
            assert.equal(hit.headers['x-accel-redirect'], undefined)
            assert(hit.raw.equals(fresh.raw), 'stored variant was not streamed')
        })
    })

    describe('disabled, fs stores', function() {
        let service: Service

        before(async function() {
            service = new Service(basePort + 2, {}, {})
            await service.start()
        })
        after(() => service.stop())

        it('should stream store hits even to requests from nginx', async function() {
            const url = sourceUrl('disabled.jpg')
            service.store('proxy_store', `${ urlHash(url) }_100x0`, fixture)
            const proxied = await service.get(`/p/${ base58Enc(url) }?mode=fit&width=100`, capable)
            assert.equal(proxied.statusCode, 200)
            assert.equal(proxied.headers['x-accel-redirect'], undefined)
            assert(proxied.raw.equals(fixture), 'stored variant was not streamed')

            const hash = uploadHash(fixture)
            service.store('upload_store', hash, fixture)
            const upload = await service.get(`/${ hash }`, capable)
            assert.equal(upload.statusCode, 200)
            assert.equal(upload.headers['x-accel-redirect'], undefined)
            assert(upload.raw.equals(fixture), 'stored upload was not streamed')
        })
    })
})
