import { OverlayAdminTokenTemplate, Transaction, type LookupAnswer, type LookupQuestion, type LookupResolver } from '@bsv/sdk';
import type { Advertisement, LookupFormula } from '@bsv/overlay';
import { isAdvertisableURI, isValidTopicOrServiceName } from '@bsv/overlay-discovery-services';

type Protocol = Advertisement['protocol'];
const PAGE_SIZE = 500; // Fits both small and standard Overlay Express profiles.
const MAX_ADVERTISEMENTS = 10_000;

export function assertAdvertisementTarget(protocol: Protocol, domain: string, capability: string): void {
  const prefix = protocol === 'SHIP' ? 'tm_' : 'ls_';
  if (!isAdvertisableURI(domain) || !isValidTopicOrServiceName(capability) || !capability.startsWith(prefix)) {
    throw new Error(`Invalid ${protocol} advertisement target`);
  }
}

async function readOutput(output: LookupAnswer['outputs'][number], protocol: Protocol, identityKey: string) {
  const { outputIndex } = output;
  // Older controller responses may contain Node's JSON representation of a Buffer.
  const raw = output.beef as number[] | { type: 'Buffer', data: number[] };
  const beef = Array.isArray(raw) ? raw : raw?.type === 'Buffer' ? raw.data : undefined;
  if (!Array.isArray(beef) || !Number.isSafeInteger(outputIndex) || outputIndex < 0) {
    throw new Error('Invalid discovery output');
  }
  const transaction = Transaction.fromBEEF(beef);
  const token = transaction.outputs[outputIndex];
  if (token?.satoshis !== 1) throw new Error('Expected a one-satoshi advertisement output');
  const ad = await OverlayAdminTokenTemplate.decodeAndVerify(token.lockingScript, protocol);
  if (ad.identityKey !== identityKey) throw new Error('Discovery returned a different identity');
  return { outpoint: `${transaction.id('hex')}.${outputIndex}`, ad: { ...ad, beef, outputIndex } };
}

/** Read one controller's sorted inventory. Never issue a replacement from a partial lookup. */
export async function readControllerAdvertisements(
  identityKey: string,
  protocol: Protocol,
  lookup: (question: LookupQuestion) => Promise<LookupAnswer>,
  index?: (question: LookupQuestion) => Promise<LookupFormula>,
): Promise<Advertisement[]> {
  const ads: Advertisement[] = [];
  const seen = new Set<string>();
  let previous: string | undefined;
  for (;;) {
    // Overlap by one. A moved boundary, repeated page, or missing SQL hydration
    // must stop reconciliation rather than look like a missing advertisement.
    const skip = Math.max(0, ads.length - 1);
    const question = {
      service: protocol === 'SHIP' ? 'ls_ship' : 'ls_slap',
      query: { identityKey, limit: PAGE_SIZE, skip, sortOrder: 'asc' },
    };
    const refs = await index?.(question);
    const answer = await lookup(question);
    if (answer?.type !== 'output-list' || !Array.isArray(answer.outputs) ||
        answer.outputs.length > PAGE_SIZE || (previous && !answer.outputs.length) ||
        (index && refs?.length !== answer.outputs.length)) {
      throw new Error(`Incomplete ${protocol} discovery page`);
    }
    for (const [i, output] of answer.outputs.entries()) {
      const { outpoint, ad } = await readOutput(output, protocol, identityKey);
      if (refs && outpoint !== `${refs[i].txid}.${refs[i].outputIndex}`) {
        throw new Error('Discovery index changed during hydration');
      }
      if (previous && i === 0) {
        if (outpoint !== previous) throw new Error('Discovery page boundary changed');
        continue;
      }
      if (seen.has(outpoint)) throw new Error('Repeated discovery outpoint');
      if (ads.length >= MAX_ADVERTISEMENTS) throw new Error('Discovery inventory exceeds supported size');
      seen.add(outpoint);
      ads.push(ad);
      previous = outpoint;
    }
    if (answer.outputs.length < PAGE_SIZE) return ads;
  }
}

/** Resolver aggregation has no shared cursor across hosts. A partial or
 * saturated public answer cannot authorize retirement of the old identity. */
export async function readPublicAdvertisements(
  resolver: LookupResolver, identityKey: string, protocol: Protocol,
): Promise<Advertisement[]> {
  const { answer, progress } = await resolver.queryDetailed({
    service: protocol === 'SHIP' ? 'ls_ship' : 'ls_slap',
    query: { identityKey, limit: PAGE_SIZE },
  }, undefined, { waitForAllHosts: true });
  if (!progress.isFinal || !progress.discoveryComplete || progress.terminalReason !== 'settled' ||
      progress.skippedHosts || progress.hostCount === 0 || progress.successfulHosts !== progress.hostCount ||
      answer?.type !== 'output-list' || !Array.isArray(answer.outputs) || answer.outputs.length >= PAGE_SIZE) {
    throw new Error(`Incomplete public ${protocol} discovery. Retain the legacy identity.`);
  }
  const ads: Advertisement[] = [];
  for (const output of answer.outputs) ads.push((await readOutput(output, protocol, identityKey)).ad);
  return ads;
}
