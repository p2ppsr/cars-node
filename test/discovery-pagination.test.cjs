const assert = require('node:assert/strict')
const test = require('node:test')
const {
  LookupResolver, MerklePath, OverlayAdminTokenTemplate, PrivateKey, ProtoWallet,
  PushDrop, Transaction, UnlockingScript, Utils
} = require('@bsv/sdk')
const { SHIPLookupService, SLAPLookupService } = require('@bsv/overlay-discovery-services')
const {
  assertAdvertisementTarget, readControllerAdvertisements, readPublicAdvertisements
} = require('../dist/src/advertisements/discovery')

const key = PrivateKey.fromRandom()
const wallet = new ProtoWallet(key)
const identityKey = key.toPublicKey().toString()
const domain = 'https://backend.example.com'
const answer = outputs => ({ type: 'output-list', outputs })

// Disposable discovery data. No funding, broadcasting or active chain access.
function fixture(lockingScript, sequence = 0) {
  const tx = new Transaction(1, [{
    sourceTXID: '00'.repeat(32), sourceOutputIndex: 0xffffffff,
    unlockingScript: new UnlockingScript().writeBin([1, 2])
  }], [{ satoshis: 1, lockingScript }], sequence)
  tx.merklePath = MerklePath.fromCoinbaseTxidAndHeight(tx.id('hex'), 1)
  return { beef: tx.toBEEF(), outputIndex: 0 }
}

for (const [protocol, capability, Service, name] of [
  ['SHIP', 'tm_example', SHIPLookupService, 'service host interconnect'],
  ['SLAP', 'ls_example', SLAPLookupService, 'service lookup availability']
]) {
  test(`${protocol} preserves previous CARS outputs and reads the new template through published discovery`, async () => {
    const previousScript = await new PushDrop(wallet).lock([
      Utils.toArray(protocol, 'utf8'), Utils.toArray(identityKey, 'hex'),
      Utils.toArray(domain, 'utf8'), Utils.toArray(capability, 'utf8')
    ], [2, name], '1', 'anyone', true)
    const currentScript = await new OverlayAdminTokenTemplate(wallet).lock(protocol, domain, capability)
    const outputs = [fixture(previousScript), fixture(currentScript, 1)]
    const refs = outputs.map(output => ({ txid: Transaction.fromBEEF(output.beef).id('hex'), outputIndex: 0 }))
    const service = new Service({
      async findRecord(query) {
        assert.equal(query.identityKey, identityKey)
        assert.equal(query.sortOrder, 'asc')
        assert.equal(query.limit, 500)
        return refs
      }
    })
    const ads = await readControllerAdvertisements(identityKey, protocol,
      async () => answer([outputs[0], { beef: Buffer.from(outputs[1].beef).toJSON(), outputIndex: 0 }]),
      question => service.lookup(question))
    assert.deepEqual(ads, outputs.map(output => ({ protocol, identityKey, domain, topicOrService: capability, ...output })))
    await assert.rejects(readControllerAdvertisements(identityKey, protocol,
      async () => answer(outputs.slice(1)), question => service.lookup(question)), /Incomplete/)
    await assert.rejects(readControllerAdvertisements(identityKey, protocol,
      async () => answer([...outputs].reverse()), question => service.lookup(question)), /changed/)
  })
}

test('the controller reads beyond the first page, detecting drift and duplicate outpoints', async t => {
  const script = await new OverlayAdminTokenTemplate(wallet).lock('SHIP', domain, 'tm_example')
  const outputs = Array.from({ length: 502 }, (_, i) => fixture(script, i))
  // Reuse the same verified script in all 502 transactions to exercise paging cheaply.
  const verified = await OverlayAdminTokenTemplate.decodeAndVerify(script, 'SHIP')
  t.mock.method(OverlayAdminTokenTemplate, 'decodeAndVerify', async () => verified)
  const queries = []
  const service = new SHIPLookupService({
    async findRecord({ skip, limit, sortOrder }) {
      queries.push([skip, limit, sortOrder])
      return outputs.slice(skip, skip + limit)
    }
  })
  await assert.rejects(service.lookup({ service: 'ls_ship', query: { identityKey, limit: 10_000 } }), /query.limit/)
  const rows = await readControllerAdvertisements(identityKey, 'SHIP', async q => answer(await service.lookup(q)))
  assert.deepEqual(queries, [[0, 500, 'asc'], [499, 500, 'asc']])
  assert.deepEqual(rows.map(ad => ad.beef), outputs.map(output => output.beef))
  await assert.rejects(readControllerAdvertisements(identityKey, 'SHIP', async ({ query }) =>
    answer(query.skip ? outputs.slice(500) : outputs.slice(0, 500))), /boundary/)
  await assert.rejects(readControllerAdvertisements(identityKey, 'SHIP', async () =>
    answer([outputs[0], outputs[0]])), /Repeated/)
})

test('incomplete or unrelated controller rows cannot trigger issuance or count toward retirement', async () => {
  const output = fixture(await new OverlayAdminTokenTemplate(wallet).lock('SHIP', domain, 'tm_example'))
  for (const result of [{ type: 'freeform' }, { type: 'output-list' }, answer([{ ...output, outputIndex: 1 }]),
    answer([{ outputIndex: 0, beef: [0] }]), answer(Array(501).fill(output))]) {
    await assert.rejects(readControllerAdvertisements(identityKey, 'SHIP', async () => result))
  }
  await assert.rejects(readControllerAdvertisements(identityKey, 'SLAP', async () => answer([output])))
  await assert.rejects(readControllerAdvertisements(PrivateKey.fromRandom().toPublicKey().toString(),
    'SHIP', async () => answer([output])), /different identity/)
})

test('public retirement requires complete transport coverage even when the SDK gives an empty aggregate', async () => {
  const resolver = failing => new LookupResolver({
    slapTrackers: ['https://first.example.com', 'https://second.example.com'],
    facilitator: { async lookup(host) {
      if (failing && host.includes('second')) throw new Error('synthetic unavailable host')
      return answer([])
    } }
  })
  assert.deepEqual(await resolver(true).query({ service: 'ls_slap', query: { identityKey } }), answer([]))
  await assert.rejects(readPublicAdvertisements(resolver(true), identityKey, 'SLAP'), /Retain/)
  assert.deepEqual(await readPublicAdvertisements(resolver(false), identityKey, 'SLAP'), [])
})

test('invalid hosted targets stop before requesting a wallet action', () => {
  assertAdvertisementTarget('SHIP', domain, 'tm_sharing')
  assertAdvertisementTarget('SLAP', domain, 'ls_color_' + 'ab'.repeat(32) + '_1')
  assert.throws(() => assertAdvertisementTarget('SHIP', domain, 'ls_example'))
  assert.throws(() => assertAdvertisementTarget('SLAP', domain, 'ls__invalid'))
  assert.throws(() => assertAdvertisementTarget('SHIP', 'http://localhost', 'tm_example'))
})
