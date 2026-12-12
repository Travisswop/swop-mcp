import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PREDICTIONS_API_BASE, SWOP_API_BASE } from './config.js';
import { getJson, postJson, UpstreamError } from './http-client.js';
import { getCatalog } from './store.js';

const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? 'https://mcp.swopme.co';
// Product pages are served by the Swop app, not by this MCP server. Building
// share links off PUBLIC_BASE_URL pointed them at mcp.swopme.co/p/... which
// has never served that route, so every link this tool handed out was a 404.
const APP_BASE_URL = process.env.PUBLIC_APP_BASE_URL ?? 'https://www.swopme.app';

// Tools that call authedCall() and therefore need a linked Swop account. The
// HTTP layer (src/app.ts) reads this to answer an unauthenticated tools/call
// with a real 401 + WWW-Authenticate challenge, which is the only signal MCP
// clients act on to start the OAuth flow. Keep in sync with the authed tools
// registered below — a name missing here silently loses its challenge.
export const AUTHED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'swop_get_token_price',
  'swop_get_sports',
  'swop_get_help',
  'swop_get_my_profile',
  'swop_list_my_tokens',
  'swop_get_my_balances',
  'swop_get_my_orders',
  'swop_get_my_smartsite',
  'swop_update_my_smartsite',
  'swop_add_link',
  'swop_remove_link',
  'swop_create_feed_post',
  'swop_create_product',
  'swop_feature_product',
  'swop_list_my_products',
  'swop_update_product',
  'swop_get_spending_delegation',
  'swop_send',
  'swop_pay_x402_link',
  'swop_get_swap_quote',
  'swop_swap',
  'swop_perps_order',
  'swop_get_my_predictions',
  'swop_prediction_order',
  'swop_cancel_prediction_order',
  'swop_create_checkout',
  'swop_get_checkout',
  'swop_list_webhooks',
  'swop_register_webhook',
  'swop_test_webhook',
  'swop_remove_webhook',
  'swop_list_embed_origins',
  'swop_register_embed_origin',
  'swop_remove_embed_origin',
  'swop_resolve_strategy_markets',
  'swop_get_my_agent',
  'swop_message_my_agent',
  'swop_update_my_agent',
]);

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): ToolResult {
  const msg =
    err instanceof UpstreamError
      ? `Swop API error (HTTP ${err.status}): ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
  return { content: [{ type: 'text', text: msg }], isError: true };
}

// The reason the backend gave, when it gave one. Both shapes appear across the
// v5 MCP routes, and a non-string value is worse than no detail at all.
function upstreamDetail(json: Record<string, unknown>): string {
  for (const key of ['message', 'error'] as const) {
    const v = json[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

// What a failed authed call says to the assistant. The old text was
// `Swop API 401: request failed`, which reads as a generic outage: the model
// either retries it unchanged or tells the user Swop is down, when the fix is
// to sign in again. Each status now names the next action instead.
//
// `isConfirm` marks the confirm step of a two-step call (send, swap, perps,
// x402, prediction order, feed post, agent change). There, a failure the model
// reads as "nothing happened" is the dangerous one: the transaction may
// already be on-chain, and building a fresh preview would send twice.
// Re-confirming the SAME previewId cannot — the backend executes a preview at
// most once — so that is the only retry this text ever recommends.
export function authedFailureMessage(
  status: number | null,
  detail: string,
  isConfirm: boolean,
): string {
  // Quoted so the backend's own wording never runs into the sentence after it.
  const said = detail ? ` Swop said: "${detail}".` : '';
  const confirmTail = isConfirm
    ? ' This was the confirm step, so it may already have gone through. Do NOT build a new preview: re-confirm the SAME previewId (a preview executes at most once, so it cannot run twice), or check the result in Swop — balance, orders, positions, feed — before telling the user it failed.'
    : '';
  if (status === null) {
    const why = detail ? ` (${detail})` : '';
    return `Could not reach Swop${why}.${confirmTail || ' Retry once; if it fails again, tell the user Swop is unreachable right now.'}`;
  }
  if (status === 401) {
    return `The Swop account link is no longer valid (HTTP 401).${said} Ask the user to reconnect Swop and sign in again — retrying without that fails the same way.${confirmTail}`;
  }
  if (status === 403) {
    return `Swop would not allow this (HTTP 403).${said} If that names a missing permission, reconnecting Swop and approving it is the fix; if it names a cap, a limit or an approval link, give the user that instead of retrying.${confirmTail}`;
  }
  if (status === 429) {
    return `Swop is rate-limiting this connection (HTTP 429).${said} Wait a few seconds before a single retry; never loop.${confirmTail}`;
  }
  if (status >= 500) {
    return `Swop had a server error (HTTP ${status}).${said}${confirmTail || " This is Swop's side, not the request: retry once, then tell the user."}`;
  }
  return `Swop rejected the request (HTTP ${status}).${said || ' No reason given.'} Fix the arguments rather than retrying unchanged.${confirmTail}`;
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

// Slim a sidecar market row down to what an assistant needs to reason and
// answer — the raw rows carry image URLs and internal fields that only
// burn context.
function slimMarket(m: Record<string, unknown>): Record<string, unknown> {
  return {
    question: m.question,
    slug: m.slug,
    eventSlug: m.eventSlug ?? m.event_slug,
    conditionId: m.conditionId,
    outcomes: m.outcomes,
    outcomePrices: m.outcomePrices,
    clobTokenIds: m.clobTokenIds,
    endDate: m.endDate,
    liquidity: m.liquidity,
    volume: m.volume ?? m.volumeNum,
    live: m.eventLive ?? m.live,
    gameStartTime: m.gameStartTime,
  };
}


// ---------- product shape ----------
// The backend (marketplace.createProduct -> buildTemplatePayload) accepts far
// more than these tools used to expose. Two traps encoded here:
//
//  1. validateTemplatePayload REQUIRES name, description AND image. They were
//     optional in this schema, so a create without them 400'd with a message
//     the assistant had no way to anticipate.
//  2. `productType` is the MARKETPLACE type (physical | digital |
//     in_person_checkout) and is mapped to an nftType via
//     PRODUCT_TYPE_TO_NFT_TYPE. This tool used to advertise nftType values
//     ("collectible", "phygital", …) in the productType field; normalizeProductType
//     does not recognise those, so it fell back and quietly created a
//     COLLECTIBLE when the caller asked for a phygital. Both fields are exposed
//     now and nftType wins when given, matching the backend's precedence.
const PRODUCT_TYPES = ['physical', 'digital', 'in_person_checkout'] as const;
const NFT_TYPES = ['phygital', 'menu', 'collectible', 'subscription', 'membership', 'coupon'] as const;

const variantSchema = z
  .array(
    z.object({
      name: z.string().min(1).describe('Variant group, e.g. "Color" or "Size"'),
      options: z.array(z.string().min(1)).describe('Choices, e.g. ["Black","White"]'),
    }),
  )
  .describe('Buyer-selectable options. Replaces the existing set when given.');

// Only send `fulfillment` when the caller actually set one of its fields:
// buildTemplatePayload treats the presence of the object as authoritative, so an
// always-sent {} would reset shippingRequired/shippingCost to false/0 on update.
const buildFulfillment = (a: {
  requiresShipping?: boolean;
  shippingCost?: number;
  digitalDeliveryNote?: string;
}) => {
  const f: Record<string, unknown> = {};
  if (a.requiresShipping !== undefined) f.requiresShipping = a.requiresShipping;
  if (a.shippingCost !== undefined) f.shippingCost = a.shippingCost;
  if (a.digitalDeliveryNote !== undefined) f.digitalDeliveryNote = a.digitalDeliveryNote;
  return Object.keys(f).length ? f : undefined;
};

// image + extraImages -> the `images` array the payload reader walks. It dedupes
// and treats the first entry as primary.
const buildImages = (image?: string, extraImages?: string[]) => {
  const urls = [image, ...(extraImages ?? [])].filter(Boolean) as string[];
  return urls.length ? urls.map((url) => ({ url })) : undefined;
};

const omitUndefined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// Tools left out of the commerce-only endpoint (/mcp/commerce): everything that
// moves money on the user's behalf, trades, or touches prediction markets. That
// endpoint is what goes into directory listings; /mcp keeps the full set.
export const COMMERCE_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'swop_get_token_price',
  'swop_get_sports',
  'swop_send',
  'swop_pay_x402_link',
  'swop_swap',
  'swop_get_swap_quote',
  'swop_perps_order',
  'swop_get_spending_delegation',
  'swop_search_markets',
  'swop_get_event_markets',
  'swop_get_event_live_status',
  'swop_get_orderbook',
  'swop_get_prices',
  'swop_get_price_history',
  'swop_get_taxonomy',
  'swop_get_taxonomy_stats',
  'swop_check_predictions_access',
  'swop_get_my_predictions',
  'swop_prediction_order',
  'swop_cancel_prediction_order',
  // Goldman Sacks agent control: can turn on autonomous trading and move vault funds.
  'swop_resolve_strategy_markets',
  'swop_get_my_agent',
  'swop_message_my_agent',
  'swop_update_my_agent',
]);

export type ServerProfile = 'full' | 'commerce';

// What the assistant tells the user Swop can do, in the user's own terms: what
// they can sell, see, send or change. This is the answer to "what can you do?"
// — it goes out as server instructions on every session and is what
// swop_get_help returns for a capability question — so it names outcomes,
// never tool names, scopes, endpoints or infrastructure. Each endpoint gets
// only the list its tools can honour.
const SELL_CAPABILITIES = [
  '- Sell: turn anything into a product with one link — people buy on a Buy page and AI agents pay automatically in USDC; show it on their Swop page; take checkout on their own website with signed webhooks; see their orders.',
  "- Their Swop page (SmartSite): change the name, bio, look and links; post to their feed.",
];
const LOOKUP_CAPABILITIES = '- Look things up: people by swop.id, any seller\'s store, their own profile, balances and the tokens they launched';
const FULL_CAPABILITIES = `What the user can do with Swop from this chat:
${SELL_CAPABILITIES.join('\n')}
- Money: see balances; send USDC, ETH, POL or any token they hold with a liquid market on Base, Ethereum, Polygon or Arbitrum to any swop.id or wallet address; pay an x402 payment link; swap tokens on Base, Ethereum, Polygon, Arbitrum or Optimism. Every payment is previewed, needs an explicit yes, and stays inside the per-transaction and daily caps they set in the Swop app.
- Trading: open or close perps positions; buy or sell prediction-market outcomes and see their positions.
- Their AI trading agent (Goldman): see what it is running — strategies, autonomy, caps, vault, playbook, proposals; talk to it; start, stop, revise or refocus a strategy; change how autonomous it is; edit its playbook; approve or reject what it proposes. Anything that adds risk or moves money is previewed first.
${LOOKUP_CAPABILITIES}, token prices and history, swap quotes, sports scores and odds, prediction markets.
Done in the Swop app, not here: signing in, cards, anything on Solana (swaps and sends), raising caps or turning AI spending on.`;
const COMMERCE_CAPABILITIES = `What the user can do with Swop from this chat:
${SELL_CAPABILITIES.join('\n')}
${LOOKUP_CAPABILITIES}.
This connection cannot move money: sends, payments, swaps, trading and their AI trading agent live in the Swop app.`;

export const capabilitiesFor = (profile: ServerProfile = 'full'): string =>
  profile === 'commerce' ? COMMERCE_CAPABILITIES : FULL_CAPABILITIES;

const CONDUCT =
  'Talk about Swop in plain language, as what the user can sell, see, send or change. Never mention tool names, scopes, endpoints, repositories, APIs or infrastructure to the user, and when asked what you can do answer from the list above and nothing beyond it. For "sell X", "make me a store" or "take payments": create the product, feature it on their SmartSite, then share its link. To buy from a Swop seller, read their store first. Always confirm prices and any payment with the user before acting.';

export const serverInstructions = (profile: ServerProfile = 'full'): string =>
  `Swop lets the user sell to people and AI agents and get paid in USDC${profile === 'commerce' ? '' : ', and run their wallet and AI trading agent'}, all from chat.\n\n${capabilitiesFor(profile)}\n\n${CONDUCT}`;

export const SERVER_INSTRUCTIONS = serverInstructions('full');

export const SERVER_VERSION = '0.2.2';

// "What can you do?" in its usual shapes. Answered from the capability list
// above instead of the backend's how-to corpus, which has no such topic and
// would otherwise dump every how-to answer.
const CAPABILITY_QUESTION =
  /\b(what (can|do|could) (you|i|we|swop)\b|what are you able|capabilit|features?\b|overview|what is swop|help me with|what else)/i;

export function buildServer(authHeader?: string, opts: { profile?: ServerProfile } = {}): McpServer {
  const server = new McpServer(
    {
      name: opts.profile === 'commerce' ? 'swop-commerce' : 'swop',
      title: 'Swop',
      version: SERVER_VERSION,
      websiteUrl: 'https://www.swopme.co',
      icons: [
        { src: 'https://mcp.swopme.co/icon.png', mimeType: 'image/png', sizes: ['512x512'] },
        { src: 'https://mcp.swopme.co/icon-256.png', mimeType: 'image/png', sizes: ['256x256'] },
      ],
    },
    { instructions: serverInstructions(opts.profile) },
  );

  // Commerce profile: every tool is still declared once below; excluded ones are
  // removed as soon as they register, so they never appear in tools/list and a
  // tools/call for them fails as an unknown tool.
  if (opts.profile === 'commerce') {
    const register = server.registerTool.bind(server);
    server.registerTool = ((name: string, config: unknown, cb: unknown) => {
      const tool = (register as (...a: unknown[]) => ReturnType<typeof register>)(name, config, cb);
      if (COMMERCE_EXCLUDED_TOOL_NAMES.has(name)) tool.remove();
      return tool;
    }) as typeof server.registerTool;
  }

  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

  // ---------- Identity ----------

  server.registerTool(
    'swop_search_identities',
    {
      title: 'Search swop.id identities',
      description:
        'Search Swop user identities (swop.ids) by handle or display name. Returns handle, display name, avatar, and public EVM/Solana wallet addresses. Use this to find a user or resolve a name to a wallet address.',
      inputSchema: {
        query: z.string().min(2).describe('Handle or name fragment, at least 2 characters (e.g. "travis")'),
        limit: z.number().int().min(1).max(20).optional().describe('Max results, default 8'),
      },
      annotations: readOnly,
    },
    ({ query, limit }) =>
      run(() => getJson(SWOP_API_BASE, '/api/v5/identity/resolve', { q: query, limit })),
  );

  server.registerTool(
    'swop_lookup_identity',
    {
      title: 'Look up a swop.id',
      description:
        'Resolve an exact swop.id handle (e.g. "travis.swop.id") to its profile: display name, avatar, and public EVM/Solana wallet addresses. Case-insensitive exact match; use swop_search_identities for fuzzy search.',
      inputSchema: {
        handle: z.string().min(1).describe('Exact swop.id handle, e.g. "travis.swop.id"'),
      },
      annotations: readOnly,
    },
    ({ handle }) => run(() => getJson(SWOP_API_BASE, '/api/v5/identity/lookup', { handle })),
  );

  // ---------- Prediction markets ----------

  server.registerTool(
    'swop_search_markets',
    {
      title: 'Search prediction markets',
      description:
        'Search Swop prediction markets (Polymarket-backed) by topic. Supports free-text search over question/event/outcomes/tags, plus live-game and sport filters. Returns market question, slug, outcomes with current prices, CLOB token ids, liquidity, and end date. Prices are 0..1 probabilities per outcome.',
      inputSchema: {
        query: z.string().optional().describe('Free-text topic search, e.g. "bitcoin", "chiefs", "fed rates"'),
        tag_id: z.string().optional().describe('Sport/category tag id from swop_get_taxonomy'),
        live: z.boolean().optional().describe('Only markets whose event is live right now'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results, default 10'),
        offset: z.number().int().min(0).optional().describe('Pagination offset'),
      },
      annotations: readOnly,
    },
    ({ query, tag_id, live, limit, offset }) =>
      run(async () => {
        const rows = (await getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/desktop/markets', {
          q: query,
          tag_id,
          live: live === undefined ? undefined : String(live),
          limit: limit ?? 10,
          offset,
        })) as Array<Record<string, unknown>>;
        return Array.isArray(rows) ? rows.map(slimMarket) : rows;
      }),
  );

  server.registerTool(
    'swop_get_event_markets',
    {
      title: 'Get all markets for an event',
      description:
        'Fetch every market for a single event by event slug — moneyline plus alternate spread/total lines and player props for sports, or all outcomes for multi-outcome events. Use after swop_search_markets when the user wants full detail on one game/event.',
      inputSchema: {
        slug: z.string().min(1).describe('Event slug from a market result (eventSlug field)'),
      },
      annotations: readOnly,
    },
    ({ slug }) =>
      run(() => getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/events/markets', { slug })),
  );

  server.registerTool(
    'swop_get_event_live_status',
    {
      title: 'Get live status of an event',
      description:
        'Check whether an event (e.g. a game) is live, its current period and elapsed time, and whether it has closed. Never infer live status from the clock — use this.',
      inputSchema: {
        slug: z.string().min(1).describe('Event slug'),
      },
      annotations: readOnly,
    },
    ({ slug }) =>
      run(() => getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/events/live', { slug })),
  );

  server.registerTool(
    'swop_get_orderbook',
    {
      title: 'Get market orderbook',
      description:
        'Fetch the live CLOB orderbook (bids/asks) for one outcome token of a prediction market. Token ids come from the clobTokenIds field of market results.',
      inputSchema: {
        tokenId: z.string().min(1).describe('CLOB token id for one outcome'),
      },
      annotations: readOnly,
    },
    ({ tokenId }) =>
      run(() => getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/orderbook', { tokenId })),
  );

  server.registerTool(
    'swop_get_prices',
    {
      title: 'Get live prices for outcome tokens',
      description:
        'Batch-fetch current best prices for up to 50 outcome token ids. Returns live book-derived prices (0..1 probabilities). Prefer this over the outcomePrices field on market rows when freshness matters — cached market rows can lag the book.',
      inputSchema: {
        tokenIds: z.array(z.string().min(1)).min(1).max(50).describe('CLOB token ids'),
      },
      annotations: readOnly,
    },
    ({ tokenIds }) =>
      run(() => postJson(PREDICTIONS_API_BASE, '/api/prediction-markets/prices', { tokenIds })),
  );

  server.registerTool(
    'swop_get_price_history',
    {
      title: 'Get price history for an outcome token',
      description:
        'Historical price series for one outcome token. Interval controls the window (e.g. "1d", "1w", "1m", "max"); fidelity is the candle resolution in minutes.',
      inputSchema: {
        tokenId: z.string().min(1).describe('CLOB token id'),
        interval: z.string().optional().describe('Window: 1h, 6h, 1d, 1w, 1m, max (default max)'),
        fidelity: z.number().int().min(1).optional().describe('Candle resolution in minutes, default 30'),
      },
      annotations: readOnly,
    },
    ({ tokenId, interval, fidelity }) =>
      run(() =>
        getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/prices-history', {
          tokenId,
          interval,
          fidelity,
        }),
      ),
  );

  server.registerTool(
    'swop_get_taxonomy',
    {
      title: 'Get sports/category taxonomy',
      description:
        'Canonical mapping of sports and categories to tag ids, for use as tag_id in swop_search_markets. Also see swop_get_taxonomy_stats for open volume and live-game counts per sport.',
      inputSchema: {},
      annotations: readOnly,
    },
    () => run(() => getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/taxonomy')),
  );

  server.registerTool(
    'swop_get_taxonomy_stats',
    {
      title: 'Get per-sport market stats',
      description: 'Open volume and live-event counts per sport/category — useful for "what is popular right now".',
      inputSchema: {},
      annotations: readOnly,
    },
    () => run(() => getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/taxonomy/stats')),
  );

  server.registerTool(
    'swop_check_predictions_access',
    {
      title: 'Check prediction-market availability',
      description:
        'Check whether prediction-market trading is available (geo-restrictions apply in some regions). Call before suggesting trading actions; market DATA tools work everywhere.',
      inputSchema: {},
      annotations: readOnly,
    },
    () => run(() => getJson(PREDICTIONS_API_BASE, '/api/prediction-markets/geoblock')),
  );

  // ---------- authed tools (Swop account linking) ----------
  // Available once the user connects their Swop account (OAuth). An
  // unauthenticated call is normally rejected at the HTTP layer with a 401 +
  // WWW-Authenticate challenge (see AUTHED_TOOL_NAMES and src/app.ts); this
  // in-tool guard stays as the backstop for transports that reach the server
  // without that pre-flight, e.g. stdio (src/stdio.ts).

  const authedCall = async (method: string, path: string, body?: unknown, timeoutMs = 20_000) => {
    if (!authHeader) {
      throw new Error(
        'Not linked to a Swop account. Connect the Swop connector with authentication (OAuth) to use this tool.',
      );
    }
    // A confirm body is the second half of a two-step money call, which is the
    // one failure where "it failed" is the expensive guess — see
    // authedFailureMessage.
    const isConfirm =
      !!body && typeof body === 'object' && (body as Record<string, unknown>).confirm === true;
    const res = await fetch(new URL(path, SWOP_API_BASE).toString(), {
      method,
      headers: {
        authorization: authHeader,
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((err: unknown): never => {
      // Timeout or network failure: the request may well have landed upstream.
      throw new Error(
        authedFailureMessage(null, err instanceof Error ? err.message : String(err), isConfirm),
      );
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(authedFailureMessage(res.status, upstreamDetail(json), isConfirm));
    return json.data ?? json;
  };

  const authedRead = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool('swop_get_token_price', {
    title: 'Swop token price',
    description: 'Verified live token spot price with provider timestamp and exact network/contract identity. Pass a symbol or exact contract; ambiguous names require clarification. Read only, no trade or AI-credit charge.',
    inputSchema: { token: z.string().min(1).max(100), address: z.string().max(120).optional(), chain: z.string().max(30).optional() },
    annotations: readOnly,
  }, params => run(() => authedCall('POST', '/api/v5/mcp/assistant/read', { action: 'token.prices', params })));

  server.registerTool('swop_get_sports', {
    title: 'Swop sports',
    description: 'Verified sports scores, schedules, statistics and available odds. UNCC means Charlotte 49ers. Use NCAA for an ambiguous college matchup, NCAAF for college football, NCAAB for college basketball. Preserve requested dates in query. No betting or trade execution.',
    inputSchema: { query: z.string().min(1).max(240), league: z.string().max(30).optional(), topic: z.enum(['scoreboard','odds','stats','injuries','props']).optional(), teams: z.array(z.string().max(80)).max(2).optional() },
    annotations: readOnly,
  }, params => run(() => authedCall('POST', '/api/v5/mcp/assistant/read', { action: 'sports.research', params }, 45000)));

  server.registerTool('swop_get_help', {
    title: 'Swop help',
    description: "Answer \"what can I do with Swop?\" (returns the plain-language list of what this connection can do for the user) and look up Swop's own how-to answers on payment previews, funded claim links, Goldman AI credits, companion pairing and saved context. Use it when the user asks what Swop can do or how a feature works; for their own data use the swop_get_my_* tools instead. Returns the closest curated answer, or says the topic is not covered.",
    inputSchema: {
      query: z
        .string()
        .max(240)
        .describe('The question in plain words, e.g. "how do claim links work" or "what are Goldman credits". Max 240 characters.'),
    }, annotations: authedRead,
  }, params =>
    run(() =>
      CAPABILITY_QUESTION.test(params.query)
        ? Promise.resolve({ message: capabilitiesFor(opts.profile), provider: 'swop', action: 'swop.help' })
        : authedCall('POST', '/api/v5/mcp/assistant/read', { action: 'swop.help', params }),
    ));


  server.registerTool(
    'swop_get_my_profile',
    {
      title: 'Get my Swop profile',
      description: "The linked user's own Swop account: name, email, and SmartSites (handle, bio). Use swop_lookup_identity or swop_search_identities for anyone else's profile. If no Swop account is connected, the call fails asking the user to connect it.",
      inputSchema: {},
      annotations: authedRead,
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/me')),
  );

  server.registerTool(
    'swop_get_my_balances',
    {
      title: 'Get my wallet balances',
      description: 'Current wallet balance snapshot for the linked Swop account (total USD and per-asset breakdown). For tokens or merchant Bucks the account has launched, use swop_list_my_tokens instead.',
      inputSchema: {},
      annotations: authedRead,
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/balances')),
  );

  server.registerTool(
    'swop_get_my_orders',
    {
      title: 'Get my orders',
      description: 'Recent marketplace orders for the linked Swop account, both sides: sales of your products and your purchases. Shows payment, escrow/settlement, and fulfillment status.',
      inputSchema: {},
      annotations: authedRead,
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/orders')),
  );

  server.registerTool(
    'swop_list_my_tokens',
    {
      title: 'List my Launchpad tokens',
      description:
        "Community tokens and merchant Bucks the linked account has launched on Base, with live balances (for the overall wallet total use swop_get_my_balances). Read-only. Merchant Bucks are STORE CREDIT (isStoreCredit: true, 2 decimals) — never add them into a portfolio or cash total. An empty list means nothing has been launched yet, not an error.",
      inputSchema: {},
      annotations: authedRead,
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/launchpad/tokens')),
  );

  server.registerTool(
    'swop_get_my_smartsite',
    {
      title: 'See my SmartSite',
      description:
        "Get the linked account's current SmartSite so you can see it BEFORE editing: name, bio, appearance (background/theme), the links already on it (icons, buttons, info bars, with their item ids for removal), product tiles, and a viewUrl to preview it. ALWAYS call this before adding or changing things so edits stay additive.",
      inputSchema: {
        smartsiteId: z.string().optional().describe('Specific SmartSite id (default: primary)'),
      },
      annotations: authedRead,
    },
    ({ smartsiteId }) =>
      run(() =>
        authedCall('GET', `/api/v5/mcp/smartsite${smartsiteId ? `?smartsiteId=${encodeURIComponent(smartsiteId)}` : ''}`),
      ),
  );

  server.registerTool(
    'swop_update_my_smartsite',
    {
      title: 'Edit my SmartSite (name, bio, background)',
      description:
        "Edit the linked account's SmartSite: display name, bio, and appearance (background color, a gradient of hex stops, a background image URL, theme/font color, font family, or header layout). Pass only what you want to change. For adding links/buttons/info bars use swop_add_link; for products use swop_create_product / swop_feature_product.",
      inputSchema: {
        name: z.string().max(80).optional().describe('New display name'),
        bio: z.string().max(500).optional().describe('New bio text'),
        backgroundColor: z.string().optional().describe('Solid background hex, e.g. "#0b0b0f"'),
        backgroundGradient: z.array(z.string()).max(8).optional().describe('Gradient hex stops, e.g. ["#5b3df5","#0b0b0f"] (clears the solid color)'),
        backgroundImg: z.string().url().optional().describe('Background/wallpaper image URL'),
        themeColor: z.string().optional().describe('Accent/theme hex color'),
        fontColor: z.string().optional().describe('Primary font hex color'),
        fontFamily: z.string().optional().describe('Font family name'),
        headerFormat: z.enum(['centered', 'left', 'cover', 'hero', 'orbit', 'card', 'bar']).optional().describe('Header layout style'),
        smartsiteId: z.string().optional().describe('Specific SmartSite id (default: primary)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) => run(() => authedCall('PATCH', '/api/v5/mcp/smartsite', args)),
  );

  server.registerTool(
    'swop_add_link',
    {
      title: 'Add a link to my SmartSite',
      description:
        "Add a link to the linked account's SmartSite, with smart placement. TWO STEPS: (1) call with just the url — the tool detects what kind of link it is (payment like Venmo/PayPal/Cash App, social, contact, website) and returns a recommendation with a text preview of each layout: a small ICON in the icon row, a link BUTTON tile, or a full-width INFOBAR call-to-action card. Show the user the message + previews and ask which they want. (2) call again with the same url plus displayAs = 'icon' | 'button' | 'infobar' to place it. You can override title / buttonName / description / style ('solid' | 'glass') for an info bar. Returns a viewUrl to preview the result.",
      inputSchema: {
        url: z.string().describe('The link to add (any URL, or mailto:/tel:)'),
        displayAs: z.enum(['icon', 'button', 'infobar']).optional().describe("Omit first to get a placement suggestion; then set to place it"),
        title: z.string().max(120).optional().describe('Override the label/title'),
        buttonName: z.string().max(40).optional().describe('Info-bar button text (e.g. "Pay", "Book")'),
        description: z.string().max(300).optional().describe('Info-bar description line'),
        style: z.enum(['solid', 'glass']).optional().describe("Info-bar card style (default solid)"),
        smartsiteId: z.string().optional().describe('Specific SmartSite id (default: primary)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) => run(() => authedCall('POST', '/api/v5/mcp/smartsite/link', args)),
  );

  server.registerTool(
    'swop_remove_link',
    {
      title: 'Remove a SmartSite link',
      description:
        "Remove a link/icon/info-bar/product tile from the SmartSite. Get the item's id and contentType from swop_get_my_smartsite (icons → 'socialTop', buttons → 'socialLarge', info bars → 'infoBar', product tiles → 'marketPlace'). Confirm with the user first.",
      inputSchema: {
        contentType: z.enum(['socialTop', 'socialLarge', 'infoBar', 'marketPlace']).describe('The kind of item to remove'),
        itemId: z.string().describe('The item id from swop_get_my_smartsite'),
        smartsiteId: z.string().optional().describe('Specific SmartSite id (default: primary)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (args) => run(() => authedCall('DELETE', '/api/v5/mcp/smartsite/link', args)),
  );

  server.registerTool(
    'swop_create_feed_post',
    {
      title: 'Post to my Swop feed',
      description:
        "Publish a PUBLIC post to the Swop feed as the linked account's SmartSite: a caption plus up to 4 media items — images and/or ONE video. Each image may be an https URL, a data:image/...;base64 URI, or bare base64 (PNG/JPEG/GIF/WebP, max 5 MB; keep inline images under ~3 MB total so the request fits). A video goes in `video` (never in `images`): either an X post link (https://x.com/<user>/status/<id> — Swop pulls the post's video itself) or an https URL to a video file (mp4/mov/m4v/webm). To CLIP, add videoStart and/or videoEnd in seconds; the posted video must be 2 minutes or shorter (100 MB max), so a longer source must be clipped. The preview returns videoSource (the X post and its author) — credit the author and link the post in the caption. Only post clips you have the right to repost. TWO-STEP like swop_send: call WITHOUT confirm to get a preview — Swop hosts the media and returns who it posts as, the exact caption, the hosted image URLs, the hosted `video` URL and a previewId. Show the user that exact caption and all media and get an explicit yes. Then call again with the SAME caption and smartsiteId, the `images` array and `video` exactly as the preview returned them, the previewId, and confirm: true. Any change after the preview is refused — preview again. Each preview publishes at most once: re-confirming it returns the same post (duplicate: true). Never confirm before the user has seen the preview.",
      inputSchema: {
        caption: z.string().max(2000).optional().describe('Post text. Hashtags and @handle.swop.id mentions work as in the app'),
        images: z
          .array(z.string().min(1))
          .max(4)
          .optional()
          .describe('Images: https URLs, data:image/...;base64 URIs, or base64. On confirm, pass the hosted URLs from the preview'),
        video: z
          .string()
          .url()
          .optional()
          .describe('One video: an X post link (x.com/<user>/status/<id>) or an https URL to a video file. On confirm, pass the hosted video URL from the preview'),
        videoStart: z.number().min(0).optional().describe('Clip start, seconds into the video (preview only)'),
        videoEnd: z.number().positive().optional().describe('Clip end, seconds into the video; the clip must be 120 s or shorter (preview only)'),
        smartsiteId: z.string().optional().describe('Post as this SmartSite (default: primary). Ids from swop_get_my_profile'),
        previewId: z.string().optional().describe('From the preview step'),
        confirm: z.boolean().optional().describe('true ONLY after the user explicitly approved the preview'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    ({ caption, images, video, videoStart, videoEnd, smartsiteId, previewId, confirm }) =>
      run(async () => {
        // Images go to the backend as given; it hosts them behind the token
        // check. Uploading here, before any token was validated, made this an
        // unauthenticated image host.
        const body = omitUndefined({ caption: caption ?? '', images: images ?? [], video, smartsiteId });
        if (confirm && previewId) {
          return authedCall('POST', '/api/v5/mcp/feed/posts', { ...body, previewId, confirm: true });
        }
        // Trim only matters when Swop fetches the video; the confirm sends the hosted clip.
        return authedCall('POST', '/api/v5/mcp/feed/posts/preview', omitUndefined({ ...body, videoStart, videoEnd }));
      }),
  );

  server.registerTool(
    'swop_create_product',
    {
      title: 'Create a product',
      description:
        "Start selling something in one call: creates a product that people can buy on the linked account's Swop SmartSite and AI agents can buy in USDC over x402, with no store setup, payment processor, or verification needed. To change an existing product use swop_update_product instead. name, description and image are all REQUIRED by the backend. Confirm name and price with the user before creating. Then call swop_feature_product to show it on the SmartSite and swop_get_product_link to share it.",
      inputSchema: {
        name: z.string().min(1).max(120).describe('Product name'),
        description: z.string().min(1).max(2000).describe('Product description (required)'),
        priceUsd: z.number().positive().describe('Price in USD (settles in USDC)'),
        image: z.string().url().describe('Primary product image URL (required)'),
        extraImages: z
          .array(z.string().url())
          .max(9)
          .optional()
          .describe('Additional image URLs, shown after the primary one'),
        productType: z
          .enum(PRODUCT_TYPES)
          .optional()
          .describe('physical (ships), digital (default), or in_person_checkout'),
        nftType: z
          .enum(NFT_TYPES)
          .optional()
          .describe('Fine-grained type; overrides productType. phygital/menu are physical, the rest digital'),
        mintLimit: z.number().int().positive().optional().describe('Inventory available, default 1'),
        keywords: z.array(z.string()).max(20).optional().describe('Search keywords'),
        variants: variantSchema.optional(),
        requiresShipping: z.boolean().optional().describe('Physical goods: collect a shipping address'),
        shippingCost: z.number().min(0).optional().describe('Flat shipping cost in USD'),
        digitalDeliveryNote: z
          .string()
          .max(500)
          .optional()
          .describe('Digital goods: what the buyer receives after purchase'),
        royaltyPercentage: z.number().min(0).max(100).optional().describe('Resale royalty percent'),
        royaltyRecipient: z.string().optional().describe('Wallet receiving royalties'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(() =>
        authedCall(
          'POST',
          '/api/v5/mcp/products',
          omitUndefined({
            name: a.name,
            description: a.description,
            price: a.priceUsd,
            image: a.image,
            images: buildImages(a.image, a.extraImages),
            productType: a.productType ?? 'digital',
            nftType: a.nftType,
            mintLimit: a.mintLimit ?? 1,
            keywords: a.keywords,
            variants: a.variants,
            fulfillment: buildFulfillment(a),
            royaltyPercentage: a.royaltyPercentage,
            royaltyRecipient: a.royaltyRecipient,
          }),
        ),
      ),
  );

  // --------------------------------------------- selling on your own website
  //
  // These let an assistant set commerce UP, not just add products to it.
  // Deliberately absent: creating a merchant API key. That would let this
  // revocable OAuth session mint a long-lived server credential that outlives
  // it and never appears in the connector UI — a real escalation, which
  // belongs at /dashboard/developer with the secret in front of the user.
  server.registerTool(
    'swop_create_checkout',
    {
      title: 'Create a checkout for a cart',
      description:
        "Take payment on the seller's own website: creates a checkout for a cart of the linked account's OWN products, so a buyer pays there instead of being sent to Swop. For a single shareable link use swop_get_product_link instead. Prices come from the seller's catalogue and must NOT be sent — a price in the request is rejected. Shipping is charged automatically for physical products, and for those the buyer's name, email and delivery address are REQUIRED (the call is refused otherwise, naming what is missing). Rails: USDC on Solana always; set offerCard when the seller is card-enabled and every item is a physical good — then the response has cardOffered: true and paymentRequest is null until the buyer picks a rail on the seller's page via the public URLs POST /api/v5/checkout-intents/{intentId}/card-payment-intents (Stripe client secret for a Payment Element) or POST .../select-crypto (publishes the Solana Pay request). Otherwise paymentRequest is returned at once (a solana: URL the buyer's wallet opens, also fine as a QR code). Settlement is automatic once the payment lands — nothing to confirm; poll swop_get_checkout for status. Show the buyer the products, quantities and total before creating.",
      inputSchema: {
        items: z
          .array(
            z.object({
              productId: z.string().describe('Product id from swop_list_my_products'),
              quantity: z.number().int().positive().max(99).describe('How many'),
              selectedOptions: z
                .record(z.string())
                .optional()
                .describe('Chosen variants, e.g. { "Color": "Black" }'),
            }),
          )
          .min(1)
          .max(50)
          .describe('The cart. Ids only — prices come from the catalogue'),
        buyerName: z.string().max(120).optional().describe("Buyer's name (required for physical items)"),
        buyerEmail: z.string().email().optional().describe("Buyer's email, for the receipt (required for physical items)"),
        buyerPhone: z.string().max(60).optional().describe("Buyer's phone, for the courier"),
        shippingAddress: z
          .object({
            line1: z.string().max(180),
            line2: z.string().max(180).optional(),
            city: z.string().max(120),
            state: z.string().max(80).optional(),
            postalCode: z.string().max(40),
            country: z.string().max(80),
          })
          .optional()
          .describe('Delivery address. Required when any item is a physical product'),
        offerCard: z
          .boolean()
          .optional()
          .describe('Offer card as well as USDC. Only takes effect when the seller is card-enabled and every item is physical; otherwise the checkout is USDC-only'),
        description: z.string().max(200).optional().describe('What this checkout is for'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(() =>
        authedCall(
          'POST',
          '/api/v5/mcp/commerce/checkout-intents',
          omitUndefined({
            items: a.items,
            paymentRail: a.offerCard ? 'buyer_choice' : undefined,
            customerInfo:
              a.buyerName || a.buyerEmail || a.buyerPhone || a.shippingAddress
                ? omitUndefined({
                    name: a.buyerName,
                    email: a.buyerEmail,
                    phone: a.buyerPhone,
                    address: a.shippingAddress,
                  })
                : undefined,
            description: a.description,
          }),
        ),
      ),
  );

  server.registerTool(
    'swop_get_checkout',
    {
      title: 'Check a checkout',
      description:
        "Read back a checkout created with swop_create_checkout: its status (active, pending_payment, paid, settled, expired, cancelled), the payment request if one is published, and the line items. Poll this after the buyer has been shown the payment to learn when it lands — paid means the buyer's money arrived; settled means the seller has been paid out. Only the linked account's own checkouts are visible.",
      inputSchema: {
        intentId: z.string().regex(/^co_[A-Za-z0-9_-]{4,40}$/).describe('The intentId returned by swop_create_checkout'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (a) =>
      run(() =>
        authedCall('GET', `/api/v5/mcp/commerce/checkout-intents/${encodeURIComponent(a.intentId)}`),
      ),
  );

  server.registerTool(
    'swop_list_webhooks',
    {
      title: 'List my webhooks',
      description:
        "Show the webhook endpoints Swop notifies when the linked account gets paid, and the events available. Two events: checkout.paid (the buyer's money arrived and an order exists) and payout.released (Swop released the seller's money — for a card sale that can be days later). Use before adding or removing one.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/commerce/webhooks')),
  );

  server.registerTool(
    'swop_register_webhook',
    {
      title: 'Add a webhook',
      description:
        "Get notified the moment the user gets paid. Register an https URL that Swop will POST a signed JSON event to when the linked account gets paid (checkout.paid) and paid out (payout.released). Returns a signing secret ONCE — tell the user to store it now; it cannot be retrieved again. Deliveries carry a Swop-Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256 of \"<t>.<raw body>\" with the secret>; failed deliveries retry for about 15 hours. Confirm the exact URL with the user first.",
      inputSchema: {
        url: z.string().url().max(2000).describe('https URL to POST events to (http allowed for localhost only)'),
        events: z
          .array(z.enum(['checkout.paid', 'payout.released']))
          .min(1)
          .optional()
          .describe('Which events to send. Default: both'),
        label: z.string().max(80).optional().describe('A name for this endpoint'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(() =>
        authedCall('POST', '/api/v5/mcp/commerce/webhooks', omitUndefined({ url: a.url, events: a.events, label: a.label })),
      ),
  );

  server.registerTool(
    'swop_test_webhook',
    {
      title: 'Send a test event to a webhook',
      description:
        "POST a signed 'ping' event to one of the linked account's webhooks right now and report the HTTP status the endpoint returned. Use to confirm an integration before relying on it.",
      inputSchema: {
        id: z.string().describe('Webhook id from swop_list_webhooks'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (a) => run(() => authedCall('POST', `/api/v5/mcp/commerce/webhooks/${encodeURIComponent(a.id)}/test`)),
  );

  server.registerTool(
    'swop_remove_webhook',
    {
      title: 'Remove a webhook',
      description:
        "Stop sending events to one of the linked account's webhook URLs. Pending deliveries to it are dropped. Confirm with the user first.",
      inputSchema: {
        id: z.string().describe('Webhook id from swop_list_webhooks'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (a) => run(() => authedCall('DELETE', `/api/v5/mcp/commerce/webhooks/${encodeURIComponent(a.id)}`)),
  );

  server.registerTool(
    'swop_list_embed_origins',
    {
      title: 'List sites allowed to frame my checkout',
      description:
        "Show which websites may currently display the linked account's Swop checkout in a frame. Use before adding or removing one so the user can see what is already allowed.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/commerce/embed-origins')),
  );

  server.registerTool(
    'swop_register_embed_origin',
    {
      title: 'Allow a site to frame my checkout',
      description:
        "Allow ONE website to display the linked account's Swop checkout inside a frame. This is a security setting: only registered origins can ever frame the checkout, so a leaked API key still cannot put it on someone else's site. Give a bare origin — scheme and host only, https (http allowed for localhost), no wildcards, no path. Confirm the exact origin with the user first.",
      inputSchema: {
        origin: z.string().min(1).describe('Bare origin, e.g. https://acme.com'),
        label: z.string().max(80).optional().describe('A note to recognise it later'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(() =>
        authedCall(
          'POST',
          '/api/v5/mcp/commerce/embed-origins',
          omitUndefined({ origin: a.origin, label: a.label }),
        ),
      ),
  );

  server.registerTool(
    'swop_remove_embed_origin',
    {
      title: 'Stop a site framing my checkout',
      description:
        "Remove a website from the list allowed to frame the linked account's checkout. Takes an id from swop_list_embed_origins. Afterwards that site can no longer display the checkout.",
      inputSchema: {
        id: z.string().min(1).describe('Origin id from swop_list_embed_origins'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (a) =>
      run(() =>
        authedCall('DELETE', `/api/v5/mcp/commerce/embed-origins/${encodeURIComponent(a.id)}`),
      ),
  );

  server.registerTool(
    'swop_feature_product',
    {
      title: 'Feature a product on my SmartSite',
      description:
        "Show an existing product on the linked account's SmartSite as a tile visitors can buy from. Pass the templateId returned by swop_create_product (or the id from swop_list_my_products). Each call ADDS a new tile and never replaces existing ones, so check swop_get_my_smartsite first to avoid duplicates; remove a tile with swop_remove_link. The product must belong to the linked account.",
      inputSchema: {
        templateId: z.string().describe('The product/template id from swop_create_product'),
        carouselTitle: z.string().max(80).optional().describe('Optional heading for the product section'),
        smartsiteId: z.string().optional().describe('Specific SmartSite id (default: primary)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) => run(() => authedCall('POST', '/api/v5/mcp/smartsite/feature-product', args)),
  );

  server.registerTool(
    'swop_list_my_products',
    {
      title: 'List my products',
      description:
        "List the linked account's OWN products (each with its id, name, price, inventory, and status); to browse another seller's products use swop_get_store. Use the id with swop_update_product (to edit or unlist) or swop_feature_product (to show it on the SmartSite).",
      inputSchema: {},
      annotations: authedRead,
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/products')),
  );

  server.registerTool(
    'swop_update_product',
    {
      title: 'Update or unlist a product',
      description:
        "Edit one of the linked account's products, or unlist it. Pass its productId (from swop_list_my_products) plus ONLY the fields to change — anything omitted keeps its current value. To unlist it, set status to 'archived'. Confirm price and name changes with the user first.",
      inputSchema: {
        productId: z.string().describe('The product id from swop_list_my_products'),
        name: z.string().max(120).optional().describe('New product name'),
        description: z.string().max(2000).optional().describe('New description'),
        priceUsd: z.number().positive().optional().describe('New price in USD (settles in USDC)'),
        image: z.string().url().optional().describe('New primary image URL'),
        extraImages: z
          .array(z.string().url())
          .max(9)
          .optional()
          .describe('Replaces the additional images. Requires image, since the full list is rewritten'),
        mintLimit: z.number().int().positive().optional().describe('New inventory available'),
        keywords: z.array(z.string()).max(20).optional().describe('Replaces the keywords'),
        variants: variantSchema.optional(),
        requiresShipping: z.boolean().optional().describe('Collect a shipping address'),
        shippingCost: z.number().min(0).optional().describe('Flat shipping cost in USD'),
        digitalDeliveryNote: z.string().max(500).optional().describe('What a buyer receives'),
        royaltyPercentage: z.number().min(0).max(100).optional().describe('Resale royalty percent'),
        royaltyRecipient: z.string().optional().describe('Wallet receiving royalties'),
        status: z.enum(['active', 'archived']).optional().describe("Set 'archived' to unlist"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (a) =>
      run(() => {
        // buildTemplatePayload falls back to the EXISTING row for anything absent,
        // so omitting a key preserves it. Two keys are presence-sensitive rather
        // than value-sensitive and must therefore stay absent unless the caller
        // set them: `variants` (checked with hasOwnProperty) and `fulfillment`
        // (its presence makes shippingRequired/shippingCost authoritative, so an
        // always-sent object would silently reset shipping to false/0).
        const images =
          a.extraImages !== undefined ? buildImages(a.image, a.extraImages) : undefined;
        return authedCall(
          'PATCH',
          `/api/v5/mcp/products/${a.productId}`,
          omitUndefined({
            name: a.name,
            description: a.description,
            price: a.priceUsd,
            image: a.image,
            images,
            mintLimit: a.mintLimit,
            keywords: a.keywords,
            variants: a.variants,
            fulfillment: buildFulfillment(a),
            royaltyPercentage: a.royaltyPercentage,
            royaltyRecipient: a.royaltyRecipient,
            status: a.status,
          }),
        );
      }),
  );

  server.registerTool(
    'swop_get_spending_delegation',
    {
      title: 'Get my AI spending settings',
      description:
        "The linked account's transaction delegation for AI assistants: whether it's active, per-transaction and daily caps, and how much of today's cap is already spent. Check before attempting a send.",
      inputSchema: {},
      annotations: authedRead,
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/delegation')),
  );

  server.registerTool(
    'swop_send',
    {
      title: 'Send money or tokens to a swop.id or wallet address',
      description:
        "Send money or tokens from the linked Swop wallet to a swop.id handle or 0x address, within the caps the user set in the Swop app. Default is USDC on Base. Other tokens the wallet holds on Base, Ethereum, Polygon or Arbitrum work too — ETH, POL, or an ERC-20 with a liquid verified market — by symbol or 0x contract address, with `chain`. Size the send with amountUsd (USD, converted at Swop's verified price) OR amount (token units), never both. Solana is not supported here (the user sends Solana assets from the Swop app). Tempo is rolling out: stablecoins only (USDC.e, pathUSD, USDT0), and a small amount is kept back for Tempo's network fee; if Swop answers that Tempo sends are not available yet, tell the user to send from the Swop app. TWO-STEP: call WITHOUT confirm first to get a preview (resolved recipient, token, chain, amount in token units and in USD, the price used, wallet balance, caps); show the user the token, chain, both amounts and the recipient, and get their explicit yes; then call again with the returned previewId, confirm: true and the same to/token/chain/amount — a confirm that states anything different from the preview is refused. Each preview executes at most once. Refused at preview: tokens the wallet does not hold, tokens without a verifiable USD price or with a thin market, sends on Ethereum under $5. Over-cap or confirm-only settings return a Swop-app approval link instead of sending: give the user the link — they approve that exact token, amount and chain in the Swop app. Never call with confirm before the user has seen the preview.",
      inputSchema: {
        to: z.string().min(1).describe('Recipient: swop.id handle (e.g. "alice.swop.id") or 0x address'),
        amountUsd: z.number().positive().max(1000).optional().describe('Amount in USD. For USDC this is the amount sent; for any other token it is converted at the verified price'),
        amount: z.string().optional().describe('Amount in token units as a decimal string (e.g. "0.25"). Use instead of amountUsd'),
        token: z.string().optional().describe('Token symbol (default USDC; ETH or POL for the native coin) or 0x contract address'),
        chain: z.enum(['base', 'ethereum', 'polygon', 'arbitrum', 'tempo']).optional().describe('Chain the token is on (default base). On tempo only USDC.e, pathUSD or USDT0'),
        previewId: z.string().optional().describe('From the preview step'),
        confirm: z.boolean().optional().describe('true ONLY after the user explicitly confirmed the preview'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ to, amountUsd, amount, token, chain, previewId, confirm }) =>
      run(() => {
        // The echo on confirm lets the backend refuse a confirm that no longer
        // describes the preview (changed token, chain, amount or recipient).
        const body = omitUndefined({ to, amountUsd, amount, token, chain });
        return confirm && previewId
          ? authedCall('POST', '/api/v5/mcp/send', { ...body, previewId, confirm: true })
          : authedCall('POST', '/api/v5/mcp/send/preview', body);
      }),
  );

  server.registerTool(
    'swop_pay_x402_link',
    {
      title: 'Pay an x402 payment link',
      description:
        "Pay an external x402 payment link (any https URL that returns an HTTP 402 USDC challenge) from the linked user's Swop wallet, within their caps. TWO-STEP like swop_send: call WITHOUT confirm to preview (amount, payee, host, caps), show it to the user and get their explicit yes, then call again with the returned previewId and confirm: true. Over-cap or no delegation returns a Swop-app approval link. Base USDC only.",
      inputSchema: {
        url: z.string().url().describe('The x402 payment link (https)'),
        previewId: z.string().optional().describe('From the preview step'),
        confirm: z.boolean().optional().describe('true ONLY after the user confirmed the preview'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    ({ url, previewId, confirm }) =>
      run(() =>
        confirm && previewId
          ? authedCall('POST', '/api/v5/mcp/pay-x402', { previewId, confirm: true })
          : authedCall('POST', '/api/v5/mcp/pay-x402/preview', { url }),
      ),
  );

  server.registerTool(
    'swop_get_swap_quote',
    {
      title: 'Get a token swap quote',
      description:
        "Get a swap quote for the linked user — EVM (via LiFi) or Solana (via Jupiter). Read-only: returns the estimated output and directs the user to complete the swap in the Swop app. For EVM, pass chain plus token ADDRESSES; for Solana, omit chain and pass token MINTS. Amounts are in the input token's base units.",
      inputSchema: {
        inputMint: z.string().describe('Input token: EVM contract address, or Solana mint'),
        outputMint: z.string().optional().describe('Output token: EVM address, or Solana mint (default USDC)'),
        amount: z.string().describe('Input amount in base units (wei / lamports / token decimals)'),
        chain: z
          .string()
          .optional()
          .describe('EVM chain for a LiFi quote: base, ethereum, polygon, arbitrum, optimism, or a numeric chain id. Omit for a Solana (Jupiter) quote.'),
      },
      annotations: authedRead,
    },
    ({ inputMint, outputMint, amount, chain }) =>
      run(() => authedCall('POST', '/api/v5/mcp/swap/quote', { inputMint, outputMint, amount, chain })),
  );

  server.registerTool(
    'swop_swap',
    {
      title: 'Execute a token swap (EVM)',
      description:
        "Execute an on-chain token swap from the linked user's Swop wallet, within their delegation caps. EVM only (via LiFi); Solana swaps still complete in the app. TWO-STEP like swop_send: call WITHOUT confirm to preview (estimated output, min received, USD value, caps); show the user the estimated output and get their explicit yes; then call again with the returned previewId and confirm: true. Gas is sponsored, and any needed token approval is handled automatically. Over-cap or no delegation returns a Swop-app approval link. Pass chain plus token ADDRESSES; amount is in the input token's base units.",
      inputSchema: {
        inputMint: z.string().describe('Input token EVM contract address'),
        outputMint: z.string().describe('Output token EVM contract address'),
        amount: z.string().describe('Input amount in base units (wei / token decimals)'),
        chain: z
          .string()
          .describe('EVM chain: base, ethereum, polygon, arbitrum, or a numeric chain id'),
        previewId: z.string().optional().describe('From the preview step'),
        confirm: z.boolean().optional().describe('true ONLY after the user confirmed the preview (output shown)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    ({ inputMint, outputMint, amount, chain, previewId, confirm }) =>
      run(() =>
        confirm && previewId
          ? authedCall('POST', '/api/v5/mcp/swap', { previewId, confirm: true })
          : authedCall('POST', '/api/v5/mcp/swap/preview', { inputMint, outputMint, amount, chain }),
      ),
  );

  server.registerTool(
    'swop_perps_order',
    {
      title: 'Open or close a perps position',
      description:
        "Open or close a Hyperliquid perpetual position for the linked user, within their margin and leverage caps set in the Swop app. The cap is MARGIN per position (e.g. $25) with a leverage ceiling (e.g. 5x) — so $25 at 5x controls ~$125 of exposure. TWO-STEP like swop_send: call WITHOUT confirm to preview (coin, direction, margin, leverage, resulting exposure, mark price); ALWAYS show the user the leverage and exposure and get explicit confirmation; then call again with previewId and confirm: true. reduceOnly:true closes/reduces an existing position. Over-cap or no delegation returns a Swop-app approval link. Perps are leveraged and can be liquidated — make the risk clear to the user.",
      inputSchema: {
        coin: z.string().min(1).describe('Perp market symbol, e.g. "BTC", "ETH", "SOL"'),
        direction: z.enum(['long', 'short']).describe('long = buy/up, short = sell/down'),
        marginUsd: z.number().positive().max(500).describe('Margin (collateral) in USD to commit'),
        leverage: z.number().min(1).max(20).describe('Leverage multiplier (capped by the user\'s setting and the market max)'),
        reduceOnly: z.boolean().optional().describe('true to close/reduce an existing position instead of opening'),
        previewId: z.string().optional().describe('From the preview step'),
        confirm: z.boolean().optional().describe('true ONLY after the user confirmed the preview (with leverage + exposure shown)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ coin, direction, marginUsd, leverage, reduceOnly, previewId, confirm }) =>
      run(() =>
        confirm && previewId
          ? authedCall('POST', '/api/v5/mcp/perps', { previewId, confirm: true })
          : authedCall('POST', '/api/v5/mcp/perps/preview', { coin, direction, marginUsd, leverage, reduceOnly }),
      ),
  );

  // ---------- Prediction-market trading (the user's own Polymarket wallet) ----------
  // Backend: /api/v5/mcp/predictions* (scope predictions.trade; reads under
  // wallet.read). BUYs reserve the delegation caps and obey the owner's Goldman
  // prediction limits server-side; SELL and cancel are risk-reducing.

  server.registerTool(
    'swop_get_my_predictions',
    {
      title: 'See my prediction bets',
      description:
        "The linked user's prediction-market (Polymarket) positions with live marks, their open limit orders, and their pUSD betting balance. Use it before selling (gives each position's tokenId and shares) or cancelling (gives orderId). To find new markets use swop_search_markets.",
      inputSchema: {},
      annotations: authedRead,
    },
    () => run(() => authedCall('GET', '/api/v5/mcp/predictions')),
  );

  server.registerTool(
    'swop_prediction_order',
    {
      title: 'Buy or sell a prediction outcome',
      description:
        "Buy or sell a prediction-market outcome (Polymarket) from the linked user's wallet. TWO-STEP like swop_send: call WITHOUT confirm to preview (live-book price, shares, cost, worst price, payout, caps and limits that apply); show the user that summary and get an explicit yes; then call again with only previewId and confirm: true. Pick the outcome by tokenId — the clobTokenIds entry at the same index as the outcome in swop_search_markets / swop_get_event_markets results — or by eventSlug + outcome name. Size with amountUsd OR shares: each share pays $1 if the outcome wins. Omit limitPrice for a market order (fills now, never worse than maxSlippageCents); set limitPrice (0-1) for a resting limit order. BUYs obey the user's AI spending caps and their Goldman prediction limits; a refusal names the limit. To sell, pass side SELL and the position's tokenId from swop_get_my_predictions.",
      inputSchema: {
        side: z.enum(['BUY', 'SELL']).optional().describe('BUY to open/add, SELL to close/reduce. Required for a preview'),
        tokenId: z.string().optional().describe('Outcome token id: one entry of clobTokenIds'),
        eventSlug: z.string().optional().describe('Instead of tokenId: the eventSlug of a market result'),
        outcome: z.string().optional().describe('With eventSlug: outcome name, e.g. "Steelers" or "Yes"'),
        marketSlug: z.string().optional().describe('With eventSlug: the market slug, when several markets share outcome names (moneyline vs spread)'),
        amountUsd: z.number().positive().max(1000).optional().describe('Dollar size: spend (BUY) or raise (SELL)'),
        shares: z.number().positive().optional().describe('Share size instead of amountUsd'),
        limitPrice: z.number().gt(0).lt(1).optional().describe('Limit price as a probability, e.g. 0.42 = 42¢. Omit for a market order'),
        maxSlippageCents: z.number().int().min(0).max(5).optional().describe('Market orders: cents past the quoted price to accept, default 2'),
        previewId: z.string().optional().describe('From the preview step'),
        confirm: z.boolean().optional().describe('true ONLY after the user explicitly confirmed the preview'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ previewId, confirm, ...order }) =>
      run(() =>
        confirm && previewId
          ? authedCall('POST', '/api/v5/mcp/predictions', { previewId, confirm: true }, 90_000)
          : authedCall('POST', '/api/v5/mcp/predictions/preview', omitUndefined(order), 45_000),
      ),
  );

  server.registerTool(
    'swop_cancel_prediction_order',
    {
      title: 'Cancel a prediction limit order',
      description:
        "Cancel one of the linked user's open prediction-market limit orders. Takes an orderId from swop_get_my_predictions; shares already filled stay filled. Confirm which order with the user first.",
      inputSchema: {
        orderId: z.string().regex(/^0x[a-fA-F0-9]{64}$/).describe('Order id from swop_get_my_predictions openOrders'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ orderId }) =>
      run(() => authedCall('DELETE', `/api/v5/mcp/predictions/orders/${encodeURIComponent(orderId)}`, undefined, 45_000)),
  );

  server.registerTool('swop_resolve_strategy_markets', {
    title: 'Resolve strategy markets',
    description: 'Resolve a requested perps universe such as gold, ETH and any stock to supported live Hyperliquid market IDs. Read-only; never places trades. Show the resulting market list when proposing a strategy revision. Stock discovery covers supported equity underlyings, not all builder-DEX assets. Requires agent.read.',
    inputSchema: { request: z.string().min(1).max(2000) },
    annotations: authedRead,
  }, ({ request }) => run(() => authedCall('POST', '/api/v5/mcp/agent/markets', { request })));

  // ---------- Goldman Sacks agent (the user's own AI trading agent) ----------
  // Backend: /api/v5/mcp/agent* (scopes agent.read / agent.write). Changes that
  // add risk or move money are two-step server-side; narrowing ones apply now.

  server.registerTool(
    'swop_get_my_agent',
    {
      title: "See my AI trading agent's strategies and settings",
      description:
        "The linked user's own AI trading agent (Goldman): what it is running and how much rope it has. Use it for \"how is my agent doing\", \"what is my strategy\", \"what is it allowed to trade\". Returns autonomy level, venue permissions and caps, vault, strategies (status, mirror settings, performance), playbook files, brain settings, recent activity, pending proposals and pending confirmations. Pass playbookFile to read one playbook in full, or mirrorLeader to preview copying a Hyperliquid trader. Read-only: to change anything use swop_update_my_agent; to chat use swop_message_my_agent.",
      inputSchema: {
        playbookFile: z.string().optional().describe('A playbook file name from playbookFiles, e.g. "strategy.md", to return its full markdown'),
        mirrorLeader: z
          .string()
          .regex(/^0x[a-fA-F0-9]{40}$/)
          .optional()
          .describe("A Hyperliquid 0x address to preview: the leader's book and the orders the vault would place"),
      },
      annotations: authedRead,
    },
    ({ playbookFile, mirrorLeader }) =>
      run(() =>
        playbookFile
          ? authedCall('GET', `/api/v5/mcp/agent/playbook/${encodeURIComponent(playbookFile)}`)
          : mirrorLeader
            ? authedCall('GET', `/api/v5/mcp/agent/mirror/preview?address=${encodeURIComponent(mirrorLeader)}`)
            : authedCall('GET', '/api/v5/mcp/agent'),
      ),
  );

  server.registerTool(
    'swop_message_my_agent',
    {
      title: 'Talk to my AI trading agent',
      description:
        "Send the user's message to their AI trading agent (Goldman) and return its reply, as if they typed it in the agent's chat: questions, market analysis, drafting a plan, editing the playbook, pause, focus. If Goldman answers with a proposal, approve or reject it with swop_update_my_agent. A bare confirmation (\"yes\", \"confirm\") is refused; confirm an armed close or deposit with swop_update_my_agent action confirm_pending. With autopilot on Goldman may trade from a chat request, so send only what the user asked.",
      inputSchema: {
        message: z.string().min(1).max(2000).describe("The user's message to Goldman"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ message }) => run(() => authedCall('POST', '/api/v5/mcp/agent/message', { message }, 90_000)),
  );

  const accessControl = z
    .object({ enabled: z.boolean().optional(), approvalRequired: z.boolean().optional() })
    .describe('enabled = venue allowed; approvalRequired:false = trades without asking');

  server.registerTool(
    'swop_update_my_agent',
    {
      title: 'Manage my AI trading agent: strategies, autonomy, caps, playbook',
      description:
        "Manage the user's AI trading agent (Goldman): start, stop, revise or refocus a strategy, set how autonomous it is, change its caps and venues, edit its playbook or brain, mirror a trader, approve or reject its proposals. Narrowing changes apply immediately: stop_strategy, set_autonomy to proposal, lowering caps, update_strategy_focus, write_playbook, update_brain, reject_proposal. Use revise_strategy to edit a specific existing plan’s market universe, entry/exit rules and rationale. This always returns a before/after preview, including when the plan is already running. Anything that adds risk or moves money returns a preview instead (revise_strategy, set_autonomy full, raising caps or enabling venues, start_strategy, mirror, approve_proposal, confirm_pending): show the user its summary, every changes line and the riskNote, get an explicit yes, then call again with only previewId and confirm: true. Previews are single-use and expire in 5 minutes. Get ids and current values from swop_get_my_agent first.",
      inputSchema: {
        action: z
          .enum([
            'set_autonomy',
            'update_station',
            'start_strategy',
            'stop_strategy',
            'update_strategy_focus',
            'revise_strategy',
            'write_playbook',
            'update_brain',
            'mirror',
            'approve_proposal',
            'reject_proposal',
            'confirm_pending',
          ])
          .optional()
          .describe('The change to make. Omit only when confirming a preview'),
        level: z.enum(['full', 'proposal']).optional().describe('set_autonomy: full = trades without asking; proposal = asks first'),
        access: z
          .record(
            z.enum(['perps', 'predictions', 'swaps', 'limitOrders', 'sends', 'aave', 'vault', 'balances', 'strategy']),
            accessControl,
          )
          .optional()
          .describe('update_station: per-venue switches to change; omitted venues keep their value. sends (money leaving the agent vault) can only be tightened here: { enabled: false } or { approvalRequired: true }; turning sends on is done in the Swop app'),
        limits: z
          .record(z.string(), z.number().min(0).nullable())
          .optional()
          .describe('update_station: caps to change, e.g. { "dailyCapUsd": 200, "maxLeverage": 3 }; null = uncapped'),
        strategyId: z.string().optional().describe('start_strategy / stop_strategy / update_strategy_focus / revise_strategy'),
        assets: z.array(z.string()).max(12).optional().describe('update_strategy_focus: market symbols, e.g. ["BTC","ETH"]'),
        revision: z.object({
          title: z.string().min(1).max(140).optional(),
          assets: z.array(z.string().min(1).max(60)).min(1).max(100).optional(),
          brief: z.string().min(1).max(2000).optional(),
          entryCondition: z.string().min(1).max(2000).optional(),
          exitCondition: z.string().min(1).max(2000).optional(),
          selectionCriteria: z.array(z.string().min(1).max(1000)).min(1).max(12).optional(),
          executionPlan: z.array(z.string().min(1).max(1000)).min(1).max(12).optional(),
          riskControls: z.array(z.string().min(1).max(1000)).min(1).max(12).optional(),
        }).strict().optional().describe('revise_strategy: explicit patch to the existing plan; omitted fields stay unchanged. Read current rules first and update contradictory ETH-only wording when broadening markets. Resolve exact assets with swop_resolve_strategy_markets. Limits, permissions and runtime are not editable here.'),

        predictionFocus: z.array(z.string()).optional().describe('update_strategy_focus: sports/leagues to focus on'),
        entryBand: z
          .object({ minEntryPrice: z.number().optional(), maxEntryPrice: z.number().optional() })
          .nullable()
          .optional()
          .describe('update_strategy_focus: prediction odds band in cents or fractions; null clears'),
        fileName: z.string().optional().describe('write_playbook: file from playbookFiles, e.g. "risk.md"'),
        content: z.string().max(16000).optional().describe('write_playbook: the FULL new markdown (replaces the file)'),
        tier: z.enum(['fast', 'deep']).optional().describe('update_brain: model tier'),
        memoryEnabled: z.boolean().optional().describe('update_brain'),
        feedSharingEnabled: z.boolean().optional().describe('update_brain: post trades to the social feed'),
        leaderAddress: z.string().optional().describe('mirror: Hyperliquid 0x address to copy (omit to keep the current leader)'),
        scaleMode: z.enum(['equity', 'fixed', 'max']).optional().describe('mirror: equity = your share of their equity; fixed = scaleMultiplier x their size; max = whole vault at their leverage'),
        scaleMultiplier: z.number().positive().max(100).optional().describe('mirror: with scaleMode fixed, e.g. 0.05 = 5% of their size'),
        leverageMode: z.enum(['cap', 'skip']).optional().describe('mirror: cap their leverage at maxLeverage, or skip positions above it'),
        maxLeverage: z.number().int().positive().optional().describe('mirror: leverage ceiling'),
        coins: z.array(z.string()).optional().describe('mirror: only copy these markets (empty = all)'),
        driftPct: z.number().min(1).max(50).optional().describe('mirror: rebalance drift threshold %'),
        copyTriggers: z.boolean().optional().describe("mirror: copy the leader's take-profit/stop-loss"),
        label: z.string().max(40).optional().describe('mirror: display label'),
        start: z.boolean().optional().describe('mirror: start it now'),
        proposalId: z.string().optional().describe('approve_proposal / reject_proposal: from pendingProposals'),
        reason: z.string().max(300).optional().describe('reject_proposal: optional reason'),
        previewId: z.string().optional().describe('From a preview response'),
        confirm: z.boolean().optional().describe('true ONLY after the user explicitly approved that preview'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ previewId, confirm, ...change }) =>
      run(() =>
        confirm && previewId
          ? authedCall('POST', '/api/v5/mcp/agent/changes', { previewId, confirm: true }, 60_000)
          : authedCall('POST', '/api/v5/mcp/agent/changes', omitUndefined(change), 60_000),
      ),
  );

  server.registerTool(
    'swop_get_product_link',
    {
      title: 'Get a shareable product link',
      description:
        "Get one link that sells to everyone: a person who opens it sees a product page with a Buy button, and an AI agent that requests it gets an x402 USDC payment challenge. Use this to share a product in chat, a social post, or a message.",
      inputSchema: {
        handle: z.string().min(1).describe('Seller swop.id, e.g. "travis.swop.id"'),
        sku: z.string().min(1).describe('Product sku/id from swop_get_store'),
      },
      annotations: readOnly,
    },
    ({ handle, sku }) =>
      run(async () => ({
        shareUrl: `${APP_BASE_URL}/p/${handle.toLowerCase()}/${sku}`,
        note: 'Humans see a product page; AI agents are redirected to the x402 pay endpoint.',
      })),
  );

  // ---------- x402 storefront ----------

  server.registerTool(
    'swop_get_store',
    {
      title: 'Get a swop.id storefront',
      description:
        "See what any swop.id sells and buy it: lists the products a swop.id sells on their SmartSite, with USDC prices and each product's x402 buyUrl (for the linked account's own catalogue use swop_list_my_products). An agent with an x402-capable wallet purchases by GETting the buyUrl: the first request returns HTTP 402 with payment instructions (exact USDC amount, network, pay-to address), and retrying with a signed X-PAYMENT header completes the purchase and returns a receipt. Always show the user the product, price, and seller and get their confirmation before paying.",
      inputSchema: {
        handle: z.string().min(1).describe('The seller swop.id, e.g. "travis.swop.id"'),
      },
      annotations: readOnly,
    },
    ({ handle }) =>
      run(() => getJson(SWOP_API_BASE, `/api/v5/x402/store/${handle.toLowerCase()}`)),
  );

  return server;
}
