import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { DateTime } from 'luxon';
import { parse as csvParse } from 'csv-parse/sync';
import { Sponsor } from './src/types';


const outputPath = 'src/pages/thanks/sponsors.json';

// GitHub and Open Collective are fetched from their APIs. Patreon has no simple API, so its members CSV is passed as the only argument.
const patreonPath = process.argv[2];
assert(patreonPath, 'Missing Patreon members CSV path argument');

const openCollectiveSlug = 'losslesscut';


// Uses the token of the GitHub CLI (`gh`), which needs the read:user scope: gh auth refresh -h github.com -s read:user
async function githubGraphql(query: string, variables: Record<string, unknown>) {
  const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { authorization: `bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  assert(response.ok, `GitHub API: ${response.status}`);
  const { data, errors } = await response.json() as { data?: unknown, errors?: { message: string }[] };
  assert(errors == null, `GitHub API: ${errors?.map((e) => e.message).join('; ')}`);
  return data;
}

// Fetches all pages of a connection on the viewer
async function githubFetchAll<T>(field: string, args: string, nodeFields: string) {
  const nodes: T[] = [];
  let after: string | null = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const data = await githubGraphql(`query($after: String) { viewer { ${field}(first: 100, after: $after${args}) { pageInfo { hasNextPage endCursor } nodes { ${nodeFields} } } } }`, { after }) as { viewer: Record<string, { pageInfo: { hasNextPage: boolean, endCursor: string }, nodes: T[] }> };
    const connection = data.viewer[field];
    assert(connection);
    nodes.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) return nodes;
    after = connection.pageInfo.endCursor;
  }
}

const githubLogin = '... on User { login } ... on Organization { login }';

async function fetchGithub() {
  // Current or last sponsorship per sponsor: whether it's public and active
  const sponsorships = z.object({
    isActive: z.boolean(),
    isOneTimePayment: z.boolean(),
    privacyLevel: z.enum(['PUBLIC', 'PRIVATE']),
    sponsorEntity: z.object({ login: z.string() }).nullable(), // null for a deleted account
  }).array().parse(await githubFetchAll('sponsorshipsAsMaintainer', ', includePrivate: true, activeOnly: false', `isActive isOneTimePayment privacyLevel sponsorEntity { ${githubLogin} }`));

  // Every new and cancelled sponsorship since the start. GitHub's API doesn't give the amounts paid to an OAuth token like the CLI's
  // (lifetimeReceivedSponsorshipValues comes back empty), so they're calculated from these: each one-time payment, and the monthly
  // price for each month of a monthly sponsorship. That's close, but tier changes and failed payments aren't counted.
  const activities = z.object({
    action: z.enum(['NEW_SPONSORSHIP', 'CANCELLED_SPONSORSHIP']),
    timestamp: z.string(),
    sponsor: z.object({ login: z.string() }).nullable(),
    sponsorsTier: z.object({ monthlyPriceInCents: z.number(), isOneTime: z.boolean() }).nullable(),
  }).array().parse(await githubFetchAll('sponsorsActivities', ', period: ALL, actions: [NEW_SPONSORSHIP, CANCELLED_SPONSORSHIP]', `action timestamp sponsor { ${githubLogin} } sponsorsTier { monthlyPriceInCents isOneTime }`));

  const githubSponsors: Sponsor[] = sponsorships.flatMap(({ isActive, isOneTimePayment, privacyLevel, sponsorEntity }) => {
    // Private sponsors don't want to be listed
    if (privacyLevel !== 'PUBLIC' || sponsorEntity == null) return [];
    const { login } = sponsorEntity;

    const events = activities.filter(({ sponsor }) => sponsor?.login === login).map((activity) => {
      const time = DateTime.fromISO(activity.timestamp);
      assert(time.isValid);
      return { ...activity, time };
    }).sort((a, b) => a.time.toMillis() - b.time.toMillis());
    const starts = events.filter(({ action }) => action === 'NEW_SPONSORSHIP');
    if (starts[0] == null) return [];

    let amountInCents = 0;
    for (const start of starts) {
      const price = start.sponsorsTier?.monthlyPriceInCents ?? 0;
      if (start.sponsorsTier?.isOneTime !== false) {
        amountInCents += price;
      } else {
        const end = events.find(({ action, time }) => action === 'CANCELLED_SPONSORSHIP' && time > start.time)?.time;
        // Paid at the start of each month: until a cancellation (at the end of a paid month), or up to and including the current month
        const months = end != null ? Math.round(end.diff(start.time, 'months').months) : Math.floor(DateTime.now().diff(start.time, 'months').months) + 1;
        amountInCents += price * Math.max(1, months);
      }
    }

    const active = isActive && !isOneTimePayment;
    const until = active ? undefined : events.at(-1)!.time;

    return [{
      id: `github_${login}`,
      type: 'github',
      name: login,
      from: starts[0].time.toISODate()!,
      until: until?.toISODate() ?? undefined,
      recurring: starts.some(({ sponsorsTier }) => sponsorsTier?.isOneTime === false),
      totalAmount: amountInCents / 100,
      active,
      url: `https://github.com/${login}`,
    }];
  });

  return githubSponsors;
}

function amountStringToNumber(s?: string | null) {
  if (s == null || String(s).trim() === '') return 0;
  // remove any character that is not a digit, dot or minus
  const cleaned = String(s).replaceAll(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function optionalDateFromString(s?: string | null) {
  if (!s || s.trim() === '') return undefined;
  const d = DateTime.fromFormat(s.replace(/\.(\d{3})\d+$/, ''), 'yyyy-MM-dd HH:mm:ss');
  if (d.isValid) return d;
  return undefined;
}

async function parsePatreon(path: string) {
  const patreonMemberSchema = z.object({
    Name: z.string(),
    Email: z.string(),
    Discord: z.string(),
    'Patron Status': z.enum(['', 'Active patron', 'Former patron', 'Declined patron']),
    'Follows You': z.enum(['Yes', 'No']),
    'Free Member': z.enum(['Yes', 'No']),
    'Free Trial': z.enum(['Yes', 'No']),
    'Lifetime Amount': z.string().transform((s) => amountStringToNumber(s)),
    'Pledge Amount': z.string().transform((s) => amountStringToNumber(s)),
    'Charge Frequency': z.string(),
    Tier: z.string(),
    Addressee: z.string(),
    Street: z.string(),
    City: z.string(),
    State: z.string(),
    Zip: z.string(),
    Country: z.string(),
    Phone: z.string(),
    'Patronage Since Date': z.string().transform((s) => optionalDateFromString(s)),
    'Last Charge Date': z.string().transform((s) => optionalDateFromString(s)),
    'Last Charge Status': z.string(),
    'Additional Details': z.string(),
    'User ID': z.string(),
    'Last Updated': z.string().transform((s) => optionalDateFromString(s)),
    Currency: z.string(),
    'Max Posts': z.string(),
    'Access Expiration': z.string().transform((s) => optionalDateFromString(s)),
    'Next Charge Date': z.string().transform((s) => optionalDateFromString(s)),
    'Full country name': z.string(),
    'Subscription Source': z.string(),
  });

  const records: Record<string, string>[] = csvParse(await readFile(path, 'utf8'), { columns: true, skip_empty_lines: true, trim: true });

  const patreonMembers: Sponsor[] = Object.values(records).map((record) => patreonMemberSchema.parse(record))
    .flatMap((member) => {
      assert(member.Currency === 'USD', `Unexpected currency: ${member.Currency}`);
      if (member['Free Member'] === 'Yes') return [];

      // 2026-01-08 02:14:21
      const from = member['Patronage Since Date'];

      return {
        id: `patreon_${member['User ID']}`,
        type: 'patreon',
        name: member.Name,
        from: from?.toISODate(),
        until: member['Access Expiration']?.toISODate(),
        recurring: member['Charge Frequency'] === 'monthly',
        // medianAmount: member['Pledge Amount'] ?? 0,
        totalAmount: member['Lifetime Amount'] ?? 0,
        active: member['Patron Status'] === 'Active patron',
        url: `https://www.patreon.com/user?u=${member['User ID']}`,
      };
    });

  return patreonMembers;
}

// Open Collective's API is public, so this needs no login
async function fetchOpenCollective() {
  const transactionSchema = z.object({
    createdAt: z.string(),
    isRefunded: z.boolean(),
    amount: z.object({ valueInCents: z.number(), currency: z.string() }),
    fromAccount: z.object({ slug: z.string(), name: z.string().nullable() }),
  });

  const transactions: z.infer<typeof transactionSchema>[] = [];
  for (let offset = 0; ; offset += 100) {
    // eslint-disable-next-line no-await-in-loop
    const response = await fetch('https://api.opencollective.com/graphql/v2', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query($slug: String, $offset: Int) { account(slug: $slug) { transactions(type: CREDIT, kind: [CONTRIBUTION], limit: 100, offset: $offset) { totalCount nodes { createdAt isRefunded amount { valueInCents currency } fromAccount { slug name } } } } }',
        variables: { slug: openCollectiveSlug, offset },
      }),
    });
    assert(response.ok, `Open Collective API: ${response.status}`);
    // eslint-disable-next-line no-await-in-loop
    const { data } = z.object({ data: z.object({ account: z.object({ transactions: z.object({ totalCount: z.number(), nodes: transactionSchema.array() }) }) }) }).parse(await response.json());
    transactions.push(...data.account.transactions.nodes);
    if (transactions.length >= data.account.transactions.totalCount || data.account.transactions.nodes.length === 0) break;
  }

  // One sponsor per contributing account
  const groups = new Map<string, typeof transactions>();
  for (const transaction of transactions.filter(({ isRefunded }) => !isRefunded)) {
    assert.strictEqual(transaction.amount.currency, 'USD');
    const { slug } = transaction.fromAccount;
    groups.set(slug, [...(groups.get(slug) ?? []), transaction]);
  }

  const sponsors: Sponsor[] = [...groups.entries()].map(([slug, contributions]) => {
    const datetimes = contributions.map(({ createdAt }) => DateTime.fromISO(createdAt));
    assert(datetimes.every((d) => d.isValid), 'Invalid date in Open Collective data');
    const earliest = datetimes.reduce((a, b) => (a < b ? a : b));
    const latest = datetimes.reduce((a, b) => (a > b ? a : b));

    const until = DateTime.now().diff(latest).as('months') < 1 ? undefined : latest.plus({ months: 1 });

    return {
      id: `opencollective_${slug}`,
      type: 'opencollective',
      // Guests without a name (their slug is like guest-1234abcd)
      name: contributions[0]!.fromAccount.name || (slug.startsWith('guest-') ? 'Guest' : slug),
      from: earliest.toISODate(),
      until: until?.toISODate() ?? undefined,
      recurring: contributions.length > 1,
      totalAmount: contributions.reduce((sum, { amount }) => sum + amount.valueInCents, 0) / 100,
      active: until == null,
      url: `https://opencollective.com/${encodeURIComponent(slug)}`,
    };
  });

  return sponsors;
}

const githubSponsors = await fetchGithub();
const patreonMembers = await parsePatreon(patreonPath);
const openCollectiveSponsors = await fetchOpenCollective();

await writeFile(outputPath, JSON.stringify([...githubSponsors, ...patreonMembers, ...openCollectiveSponsors], null, 2), 'utf8');
