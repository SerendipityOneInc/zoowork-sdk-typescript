import { describe, expect, it, vi } from 'vitest'
import { createZooworkClient, ZooworkError, type AppDataWrite } from './index.js'

const appId = 'app_demo'
const base = '/service/v1/apps'
const app = base + '/app_demo'
const key = 'same-operation'
const fields = { total: 12, tags: ['retail'] }
const order = 'orders/订单 #1'
const preview = { external_user_id: 'test-user', version: 2, ttl_seconds: 900 }
const viewer = { external_user_id: 'u_42', role: 'contributor', parent_origin: 'https://bi.example.com' } as const
const query = {
  collection: 'orders',
  orderBy: { field: 'total', direction: 'desc' as const },
  cursor: 'abc+/=',
}
const writes: AppDataWrite[] = [
  { op: 'set', path: order, data: fields },
  { op: 'update', path: order, data: { total: 20 } },
  { op: 'delete', path: 'orders/old' },
]
const wire = { future_field: 'unchanged' }

function client() {
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
    Response.json(wire),
  )
  return { fetch, apps: createZooworkClient({ apiKey: 'test-key', fetch }).apps }
}

type Call = (apps: ReturnType<typeof client>['apps']) => Promise<unknown>
const calls: [string, Call, string, string, boolean?, unknown?][] = [
  ['list', (a) => a.list({ cursor: 'abc+/=', limit: 3 }), 'GET', base + '?cursor=abc%2B%2F%3D&limit=3'],
  ['get', (a) => a.get(appId), 'GET', app],
  ['update', (a) => a.update(appId, { limits: { app_runs_per_day: 10 } }, key), 'POST',
    app + '/update', true, { limits: { app_runs_per_day: 10 } }],
  ['delete', (a) => a.delete(appId, key), 'POST', app + '/delete', true],
  ['versions', (a) => a.versions(appId, { limit: 2 }), 'GET', app + '/versions?limit=2'],
  ['restore', (a) => a.restore(appId, 1, key), 'POST', app + '/restore', true, { version: 1 }],
  ['go live', (a) => a.goLive(appId, 2, key), 'POST', app + '/go-live', true, { version: 2 }],
  ['comments', (a) => a.comments(appId, { version: 2 }), 'GET', app + '/comments?version=2'],
  ['preview session', (a) => a.previewSessions.create(appId, preview, key), 'POST',
    app + '/preview-sessions', true, preview],
  ['viewer session', (a) => a.viewerSessions.create(appId, viewer, key), 'POST',
    app + '/viewer-sessions', true, viewer],
  ['revoke', (a) => a.viewerSessions.revoke(appId, 'vs#1', key), 'POST',
    app + '/viewer-sessions/vs%231/revoke', true],
  ['document', (a) => a.data.get(appId, 'orders', '订单 #1'), 'GET',
    app + '/data/docs/orders/%E8%AE%A2%E5%8D%95%20%231'],
  ['set', (a) => a.data.set(appId, order, fields, key), 'POST',
    app + '/data/set', true, { path: order, data: fields }],
  ['patch', (a) => a.data.update(appId, order, fields, key), 'POST',
    app + '/data/update', true, { path: order, data: fields }],
  ['delete document', (a) => a.data.delete(appId, order, key), 'POST',
    app + '/data/delete', true, { path: order }],
  ['query', (a) => a.data.query(appId, query), 'POST', app + '/data/query', false, query],
  ['batch', (a) => a.data.batch(appId, writes, key), 'POST', app + '/data/batch', true, { writes }],
]

describe('Project Apps', () => {
  it.each(calls)('%s uses the public wire contract', async (_, call, method, path, write, body) => {
    const { apps, fetch } = client()
    expect(await call(apps)).toEqual(wire)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    const request = new Request(url, init)
    expect(new URL(request.url).pathname + new URL(request.url).search).toBe(path)
    expect(request.method).toBe(method)
    expect(request.headers.get('authorization')).toBe('Bearer test-key')
    expect(request.headers.get('idempotency-key')).toBe(write ? key : null)
    if (body === undefined) expect(await request.text()).toBe('')
    else expect(await request.json()).toEqual(body)
  })

  it('rejects a blank write key and ambiguous document segments before sending', () => {
    const { apps, fetch } = client()
    expect(() => apps.delete(appId, ' ')).toThrow(TypeError)
    for (const segment of ['..', 'x/y', 'x%2fy', 'x\\y']) {
      expect(() => apps.data.get(appId, 'orders', segment)).toThrow(TypeError)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('preserves Project gateway errors', async () => {
    const { apps, fetch } = client()
    fetch.mockResolvedValueOnce(Response.json({ code: 'service_api.not_found', detail: 'Disabled' }, { status: 404 }))
    const request = apps.get(appId)
    await expect(request).rejects.toBeInstanceOf(ZooworkError)
    await expect(request).rejects.toMatchObject({ status: 404, type: 'service_api.not_found' })
  })
})
