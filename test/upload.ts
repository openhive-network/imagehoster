import {PrivateKey} from '@hiveio/dhive'
import assert from 'assert'
import * as child_process from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import 'mocha'
import needle from 'needle'
import * as path from 'path'

import {app} from './../src/app'
import {ensureRedis} from './../src/common'
import {parseAccountList} from './../src/upload'

import {mockAccounts, testKeys} from './index'

export async function uploadImage(data: Buffer, port: number, account = 'foo', key: PrivateKey = testKeys.foo) {
    return new Promise<any>((resolve, reject) => {
        const hash = crypto.createHash('sha256')
            .update('ImageSigningChallenge')
            .update(data)
            .digest()
        const payload = {
            foo: 'bar',
            image_file: {
                filename: 'test.jpg',
                buffer: data,
                content_type: 'image/jpeg',
            },
        }
        const signature = key.sign(hash).toString()
        const url = `http://localhost:${ port }/${ account }/${ signature }`
        needle.post(
            url,
            payload,
    {multipart: true},
            (error, response, body) => {
                if (error) {
                    reject(error)
                } else {
                    resolve({response, body})
                }
            },
        )
    })
}

describe('upload', () => {
    const port = 63205
    const server = http.createServer(app.callback())

    before((done) => { server.listen(port, '127.0.0.1', done) })
    after((done) => { server.close(done) })

    it('should upload image', async function() {
        this.slow(500)
        const file = path.resolve(__dirname, 'test.jpg')
        const data = fs.readFileSync(file)
        const {response, body} = await uploadImage(data, port)
        assert.equal(response.statusCode, 200)
        const {url} = body
        const [key, fname] = url.split('/').slice(-2)
        assert.equal(key, 'DQmZi174Xz96UrRVBMNRHb6A2FfU3z1HRPwPPQCgSMgdiUT')
        assert.equal(fname, 'test.jpg')
        const res = await needle('get', `:${ port }/${ key }/bla.bla`)
        assert.equal(res.statusCode, 200)
        assert(crypto.timingSafeEqual(res.body, data), 'file same')
    })

    it('should not upload unsupported formats', async function() {
        const data = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>')
        const {response} = await uploadImage(data, port)
        assert.equal(response.statusCode, 400)
    })

    describe('quota exemption', () => {
        // config/test.toml: max = 3, exempt_accounts = ['bar', 'cpcensorshiptest', 'lowrep']
        const testImage = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))

        before(() => {
            mockAccounts.cpcensorshiptest = {...mockAccounts.foo, name: 'cpcensorshiptest'}
            mockAccounts.lowrep = {...mockAccounts.foo, name: 'lowrep', reputation: '-10525900772718'}
        })
        after(() => {
            delete mockAccounts.cpcensorshiptest
            delete mockAccounts.lowrep
        })

        async function redisClient(context: Mocha.Context) {
            if (!require('config').has('redis_url')) {
                context.skip()
            }
            const client = await ensureRedis()
            assert(client, 'redis is configured')
            return client
        }

        it('should let an exempt account upload past the maximum uncounted (requires Redis)', async function() {
            this.slow(2000)
            const client = await redisClient(this)
            await client.del('limit:bar')
            for (let i = 0; i < 5; i++) {
                const {response} = await uploadImage(testImage, port, 'bar', testKeys.bar)
                assert.equal(response.statusCode, 200, `upload ${ i + 1 }`)
            }
            assert.equal(await client.exists('limit:bar'), 0)
        })

        it('should refuse an account that is not exempt once past the maximum (requires Redis)', async function() {
            this.slow(2000)
            const client = await redisClient(this)
            await client.del('limit:foo')
            // the attempt being made counts too, so max = 3 admits two uploads
            for (let i = 0; i < 2; i++) {
                const {response} = await uploadImage(testImage, port)
                assert.equal(response.statusCode, 200, `upload ${ i + 1 }`)
            }
            const {response, body} = await uploadImage(testImage, port)
            assert.equal(response.statusCode, 429)
            assert.equal(body.error.name, 'qouta_exceeded')
            assert.equal(await client.zCard('limit:foo'), 3)
        })

        it('should still refuse a blacklisted exempt account', async function() {
            const {response, body} = await uploadImage(testImage, port, 'cpcensorshiptest')
            assert.equal(response.statusCode, 451)
            assert.equal(body.error.name, 'blacklisted')
        })

        it('should still refuse an exempt account below the reputation minimum', async function() {
            const {response, body} = await uploadImage(testImage, port, 'lowrep')
            assert.equal(response.statusCode, 403)
            assert.equal(body.error.name, 'deplorable')
        })
    })

    describe('parseAccountList', () => {
        it('should take a list or a comma-separated string of names', () => {
            assert.deepEqual(parseAccountList(['a', ' b ', '']), ['a', 'b'])
            assert.deepEqual(parseAccountList(' a , b ,'), ['a', 'b'])
            assert.deepEqual(parseAccountList('probe'), ['probe'])
        })

        it('should give no names for an absent or empty value', () => {
            assert.deepEqual(parseAccountList(undefined), [])
            assert.deepEqual(parseAccountList(''), [])
            assert.deepEqual(parseAccountList(' , '), [])
            assert.deepEqual(parseAccountList([]), [])
        })

        it('should reject a value that is not a list of names', () => {
            assert.throws(() => parseAccountList(42), /Invalid account list/)
            assert.throws(() => parseAccountList(['a', 1]), /Invalid account list/)
            assert.throws(() => parseAccountList({a: 1}), /Invalid account list/)
        })

        function configuredExemptAccounts(env: Record<string, string>) {
            const script = "process.stdout.write(JSON.stringify(require('config').get('upload_limits.exempt_accounts')))"
            const environment: NodeJS.ProcessEnv = {...process.env, NODE_ENV: 'production', ...env}
            delete environment.NODE_CONFIG
            if (!('UPLOAD_LIMIT_EXEMPT_ACCOUNTS' in env)) {
                delete environment.UPLOAD_LIMIT_EXEMPT_ACCOUNTS
            }
            const out = child_process.execFileSync(process.execPath, ['-e', script], {env: environment})
            return parseAccountList(JSON.parse(out.toString()))
        }

        it('should read UPLOAD_LIMIT_EXEMPT_ACCOUNTS as a comma-separated list', function() {
            this.slow(1000)
            assert.deepEqual(configuredExemptAccounts({UPLOAD_LIMIT_EXEMPT_ACCOUNTS: ' a , b ,'}), ['a', 'b'])
        })

        it('should exempt no account when UPLOAD_LIMIT_EXEMPT_ACCOUNTS is unset or empty', function() {
            this.slow(1000)
            assert.deepEqual(configuredExemptAccounts({}), [])
            assert.deepEqual(configuredExemptAccounts({UPLOAD_LIMIT_EXEMPT_ACCOUNTS: ''}), [])
        })
    })
})
