import { expect, it } from 'vitest'
import { createZooworkClient, type AgentResource, type McpRegistrationUpdate, type RegisteredMcpReference } from './index.js'

it('maps tenant registration operations, references and server errors to the public API', async () => {
  const requests: Array<{ url: URL; init: RequestInit | undefined }> = []
  const client = createZooworkClient({
    apiKey: 'test-key',
    fetch: async (input, init) => {
      const url = new URL(input)
      requests.push({ url, init })
      if (url.pathname.endsWith('/agents/agent-example')) {
        return Response.json({
          agent_id: 'agent-example',
          declared: { mcp: [{ type: 'registered', server_id: 't-12345678' }] },
          registered_mcp_status: { 't-12345678': 'inactive' },
        })
      }
      if (url.pathname.endsWith('/missing')) {
        return Response.json({ code: 'server_not_found', detail: 'Server not found' }, { status: 404 })
      }
      return Response.json({ server_id: 't-12345678', future_field: true }, { status: url.pathname.endsWith(':enable') ? 202 : 200 })
    },
  })
  const id = 't-12345678'
  const action = { revision: 3 }
  const ref: RegisteredMcpReference = { type: 'registered', server_id: id }
  const resource: AgentResource = { name: 'agent', mcp: [{ name: 'legacy', url: 'https://legacy.example/mcp' }, ref] }
  const { mcpServers } = client
  const create = { display_name: 'ERP', upstream: { url: 'https://erp.example/mcp' }, tools: [{ name: 'read', access: 'read' as const }] }
  await mcpServers.create(create, 'create-1')
  await mcpServers.list({ limit: 20, cursor: 'next+/=', status: 'active' })
  expect(await mcpServers.get(id)).toHaveProperty('future_field', true)
  await mcpServers.update(id, { ...action, display_name: 'New' })
  await mcpServers.refreshTools(id, action)
  await mcpServers.enable(id, action, 'enable-1')
  await mcpServers.disable(id, action)
  await mcpServers.retire(id, { ...action, reason: 'keep audit' }, 'retire-1')
  await mcpServers.auditEvents(id, { cursor: 'audit' })
  await client.createAgent({ resource })
  expect(await client.getAgent('agent-example')).toMatchObject({
    declared: { mcp: [ref] },
    registered_mcp_status: { [id]: 'inactive' },
  })
  await expect(mcpServers.get('missing')).rejects.toMatchObject({ status: 404, type: 'server_not_found' })

  const base = '/service/v1/mcp/servers'
  expect(requests.slice(0, 9).map(({ url, init }) => [init?.method ?? 'GET', url.pathname])).toEqual([
    ['POST', base],
    ['GET', base],
    ['GET', base + '/' + id],
    ['PATCH', base + '/' + id],
    ['POST', base + '/' + id + ':refresh_tools'],
    ['POST', base + '/' + id + ':enable'],
    ['POST', base + '/' + id + ':disable'],
    ['DELETE', base + '/' + id],
    ['GET', base + '/' + id + '/audit_events'],
  ])
  expect(Object.fromEntries(requests[1]!.url.searchParams)).toEqual({ cursor: 'next+/=', limit: '20', status: 'active' })
  expect(Object.fromEntries(requests[7]!.url.searchParams)).toEqual({ revision: '3', reason: 'keep audit' })
  expect(requests[7]!.init?.body).toBeUndefined()
  expect(requests[0]!.init?.headers).toMatchObject({ Authorization: 'Bearer test-key', 'Idempotency-Key': 'create-1' })
  expect(requests[5]!.init?.headers).toMatchObject({ 'Idempotency-Key': 'enable-1' })
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual(create)
  expect(JSON.parse(String(requests[9]!.init?.body)).resource.mcp).toEqual(resource.mcp)
})

it('reads project MCP usage with the API query names', async () => {
  const urls: URL[] = []
  const usage = { group_by: 'tool', total: { calls: 2, errors: 1 }, items: [], truncated: false }
  const { mcpServers } = createZooworkClient({
    apiKey: 'test-key',
    fetch: async (input) => {
      urls.push(new URL(input))
      return urls.length < 3
        ? Response.json(usage)
        : Response.json({ code: 'usage_not_supported', detail: 'Not supported' }, { status: 501 })
    },
  })
  expect(await mcpServers.usage({
    startDate: '2026-12-01', endDate: '2026-12-29', serverId: 't-12345678', agentId: 'agt_example', groupBy: 'tool',
  })).toEqual(usage)
  await mcpServers.usage()
  await expect(mcpServers.usage()).rejects.toMatchObject({ status: 501, type: 'usage_not_supported' })
  expect(urls.map(({ pathname }) => pathname)).toEqual(Array(3).fill('/service/v1/mcp/usage'))
  expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({
    start_date: '2026-12-01', end_date: '2026-12-29', server_id: 't-12345678', agent_id: 'agt_example', group_by: 'tool',
  })
  expect(urls[1]!.search).toBe('')
})

it('keeps direct URL declarations and registered references mutually exclusive', () => {
  const registered = { type: 'registered', server_id: 't-12345678' } satisfies RegisteredMcpReference
  // @ts-expect-error Registered references cannot carry a direct URL, even in an Agent resource literal.
  const mixed: AgentResource = { name: 'agent', mcp: [{ type: 'registered', server_id: 't-12345678', name: 'legacy', url: 'https://legacy.example/mcp' }] }
  // @ts-expect-error A direct URL declaration cannot specify a registered server ID.
  const directWithId: AgentResource = { name: 'agent', mcp: [{ name: 'legacy', url: 'https://legacy.example/mcp', server_id: registered.server_id }] }
  const withTransport = { ...registered, transport: 'sse' }
  // @ts-expect-error Registered references exclude direct URL fields on assigned values as well.
  const registeredWithTransport: RegisteredMcpReference = withTransport
  void [mixed, directWithId, registeredWithTransport]
})

it('requires a mutable field in a registration update', () => {
  const clearDescription: McpRegistrationUpdate = { revision: 3, description: '' }
  // @ts-expect-error A revision by itself does not change the registration.
  const revisionOnly: McpRegistrationUpdate = { revision: 3 }
  // @ts-expect-error A reason is audit metadata, not a mutable registration field.
  const reasonOnly: McpRegistrationUpdate = { revision: 3, reason: 'maintenance' }
  void [clearDescription, revisionOnly, reasonOnly]
})
