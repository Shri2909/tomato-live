/**
 * Auth, examples and error codes shown at /docs. This only edits the generated OpenAPI document: nothing
 * here is used to check a request or to build a response.
 */

interface RouteDocs {
  auth: string;
  /** Example values for path parameters. */
  params?: Record<string, string>;
  /** Left out where the route's own schema already carries an example, or there is no body. */
  request?: unknown;
  /** Example answer for each success status. */
  ok: Record<number, unknown>;
  /** "CODE: message" for each error status. */
  errors?: Record<number, string[]>;
  /** Replaces the route's own description. */
  description?: string;
}

const ORDER_ID = '3f2a9c1e-7b4d-4c8a-9e21-5d6f0a1b2c3d';
const RIDER_ID = 'b4e20c3e-d9a5-4ad1-91a6-28adcce9414b';
const OFFER_ID = 'cb541802-1198-44b0-9ee0-600e873e0f32';
const USER_ID = 'fc33adbf-c3bc-40d4-9041-2b1f6a7c8d9e';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.<payload>.<signature>';

const order = (status: string, payment: string, rider: string | null) => ({
  id: ORDER_ID,
  status,
  total: 400,
  payment_status: payment,
  customer_id: USER_ID,
  restaurant_id: '7a0a69b6-b244-4f10-8b7e-1c2d3e4f5a6b',
  rider_id: rider,
  items: [{ name: 'Dosa', price: 200, qty: 2 }],
  delivery_location: { lat: 12.98, lng: 77.6 },
  cancel_reason: null,
  created_at: '2026-12-26T12:00:00.000Z',
  updated_at: '2026-12-26T12:01:00.000Z',
});

const UNAUTHENTICATED = 'UNAUTHENTICATED: A valid bearer token is required';
const ROLE = 'FORBIDDEN: Your role cannot do this';
const UNAVAILABLE = 'UNAVAILABLE: Temporarily unavailable, try again';
const SLOW_DOWN = 'RATE_LIMITED: Too many requests, slow down';
const BAD_INPUT = 'VALIDATION_ERROR: body/... (names the field and what is wrong with it)';

const PUBLIC = 'No token.';
const bearer = (who: string) => `Bearer token. ${who}`;

const ROUTES: Record<string, RouteDocs> = {
  'get /health': { auth: PUBLIC, ok: { 200: { ok: true } }, errors: { 500: ['INTERNAL: Something went wrong'] } },
  'get /health/ready': {
    auth: PUBLIC,
    description: '503 with the same body shape, the failing part false, when the database or Redis is unreachable.',
    ok: { 200: { ok: true, db: true, redis: true } },
  },
  'post /api/auth/login': {
    auth: PUBLIC,
    request: { email: 'customer@tomato.test', password: 'tomato-demo-customer-2026' },
    ok: { 200: { token: TOKEN, user: { id: USER_ID, role: 'customer' } } },
    errors: {
      400: [BAD_INPUT],
      401: ['INVALID_CREDENTIALS: Wrong email or password'],
      429: [SLOW_DOWN, 'RATE_LIMITED: Too many logins at once, try again'],
      503: [UNAVAILABLE],
    },
  },
  'post /api/eval/actors': {
    auth: 'No token. The route exists only when ENABLE_EVAL_HOOKS=true.',
    request: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    ok: {
      200: {
        riders: [{ id: RIDER_ID, token: TOKEN, capacity: 2 }],
        restaurants: [{ id: '7a0a69b6-b244-4f10-8b7e-1c2d3e4f5a6b', token: TOKEN }],
        customers: [{ id: USER_ID, token: TOKEN }],
      },
    },
    errors: { 400: [BAD_INPUT], 503: [UNAVAILABLE] },
  },
  'post /api/orders': {
    auth: bearer('Role: customer.'),
    ok: { 201: order('PLACED', 'UNPAID', null) },
    errors: {
      400: ['IDEMPOTENCY_KEY_REQUIRED: Send an Idempotency-Key header with this request', BAD_INPUT],
      401: [UNAUTHENTICATED],
      403: [ROLE],
      404: ['RESTAURANT_NOT_FOUND: Restaurant not found'],
      409: ['IDEMPOTENCY_KEY_IN_PROGRESS: A request with this Idempotency-Key is still running'],
      422: ['IDEMPOTENCY_KEY_REUSED: This Idempotency-Key was used with a different request'],
      429: [SLOW_DOWN],
      503: [UNAVAILABLE],
    },
  },
  'get /api/orders/{id}': {
    auth: bearer('The order\'s customer, restaurant, assigned or offered rider, or admin.'),
    params: { id: ORDER_ID },
    ok: { 200: order('READY', 'PAID', RIDER_ID) },
    errors: {
      401: [UNAUTHENTICATED],
      403: ['FORBIDDEN: This order is not yours'],
      404: ['NOT_FOUND: Order not found'],
      503: [UNAVAILABLE],
    },
  },
  'post /api/orders/{id}/status': {
    auth: bearer('Restaurant, assigned rider, customer (own order) or admin, as the change requires.'),
    params: { id: ORDER_ID },
    request: { status: 'ACCEPTED' },
    ok: { 200: order('ACCEPTED', 'PAID', null) },
    errors: {
      400: [BAD_INPUT],
      401: [UNAUTHENTICATED],
      403: ['FORBIDDEN: Your role cannot set an order to ...', 'FORBIDDEN: This order is not yours'],
      404: ['NOT_FOUND: Order not found'],
      409: ['ILLEGAL_TRANSITION: Order is PLACED; cannot change to READY', 'PAYMENT_REQUIRED: The order has not been paid'],
      503: [UNAVAILABLE],
    },
  },
  'post /api/payments/webhook': {
    auth: 'No token. The X-Signature header proves who sent it.',
    request: { id: 'evt_1', type: 'payment.succeeded', data: { order_id: ORDER_ID, amount: 400 } },
    ok: { 200: { received: true } },
    errors: {
      400: ['VALIDATION_ERROR: Body is not valid JSON', BAD_INPUT],
      401: ['INVALID_SIGNATURE: Invalid signature'],
      404: ['NOT_FOUND: Order not found'],
      409: ['ORDER_CANCELLED: The order is cancelled', 'EVENT_ID_REUSED: This event id was used for another order'],
      422: ['AMOUNT_MISMATCH: Amount differs from the order total'],
      503: [UNAVAILABLE],
    },
  },
  'post /api/riders/{id}/location': {
    auth: bearer('Role: rider, sending their own position.'),
    params: { id: RIDER_ID },
    request: { lat: 12.9716, lng: 77.5946 },
    ok: { 200: { ok: true } },
    errors: {
      400: [BAD_INPUT],
      401: [UNAUTHENTICATED],
      403: ['FORBIDDEN: You can only send your own location', ROLE],
      404: ['NOT_FOUND: Not found'],
      429: [SLOW_DOWN],
      503: [UNAVAILABLE],
    },
  },
  'get /api/riders/{id}/offers': {
    auth: bearer('That rider, or admin.'),
    params: { id: RIDER_ID },
    ok: { 200: { offers: [{ offer_id: OFFER_ID, order_id: ORDER_ID }] } },
    errors: {
      401: [UNAUTHENTICATED],
      403: ['FORBIDDEN: These are not your offers', ROLE],
      404: ['NOT_FOUND: Not found'],
      503: [UNAVAILABLE],
    },
  },
  'post /api/riders/{id}/offers/{offerId}/accept': {
    auth: bearer('Role: rider, accepting their own offer.'),
    params: { id: RIDER_ID, offerId: OFFER_ID },
    ok: { 200: { offer_id: OFFER_ID, order_id: ORDER_ID, status: 'ACCEPTED' } },
    errors: {
      401: [UNAUTHENTICATED],
      403: ['FORBIDDEN: These are not your offers', ROLE],
      404: ['NOT_FOUND: Offer not found'],
      409: ['OFFER_EXPIRED: This offer has expired', 'OFFER_NOT_AVAILABLE: This order is no longer available'],
      503: [UNAVAILABLE],
    },
  },
  'get /api/orders/{id}/track': {
    auth: bearer('The order\'s customer, or admin. ?token= is also accepted.'),
    params: { id: ORDER_ID },
    ok: {
      200:
        'retry: 3000\nid: 5\ndata: {"type":"snapshot","order_id":"' +
        ORDER_ID +
        '","status":"READY","payment_status":"PAID","rider_id":"' +
        RIDER_ID +
        '","rider_location":{"lat":12.972,"lng":77.595},"eta_seconds":210,"eta_basis":"live","stale":false,"version":5}\n\n',
      204: null,
    },
    errors: {
      401: [UNAUTHENTICATED],
      403: ['FORBIDDEN: This order is not yours', ROLE],
      404: ['NOT_FOUND: Order not found'],
      503: [UNAVAILABLE, 'UNAVAILABLE: Too many streams, try again'],
    },
  },
  'post /api/support/ask': {
    auth: bearer('Customer (own orders) or admin.'),
    request: { question: 'where is my order?', order_id: ORDER_ID },
    ok: {
      200: {
        answer: 'Your order is ACCEPTED. No delay is detected right now.',
        order_id: ORDER_ID,
        status: 'ACCEPTED',
        delay_reason: 'ON_TIME',
        eta_seconds: 840,
        tool_calls: ['get_order_status'],
        source: 'template',
        as_of: '2026-12-26T12:30:00.000Z',
      },
    },
    errors: {
      400: [BAD_INPUT],
      401: [UNAUTHENTICATED],
      403: [ROLE],
      404: ['NOT_FOUND: Order not found'],
      429: ['RATE_LIMITED: Too many questions, wait a little'],
      503: [UNAVAILABLE],
    },
  },
  'get /api/admin/delays': {
    auth: bearer('Role: admin.'),
    description:
      'Orders of the last 24 hours that are late, or whose rider has sent no position for a minute. ' +
      'Paid orders first, then oldest first; at most 100. The reasons come from fixed rules.',
    ok: {
      200: {
        orders: [
          {
            order_id: ORDER_ID,
            status: 'READY',
            delay_reason: 'NO_RIDER_AVAILABLE',
            waiting_seconds: 900,
            rider_silent: false,
          },
        ],
      },
    },
    errors: { 401: [UNAUTHENTICATED], 403: [ROLE], 503: [UNAVAILABLE] },
  },
};

export const API_DESCRIPTION =
  'Order dispatch and live tracking backend.\n\n' +
  'Every error is {"error":{"code","message"}}. Besides the codes listed on a route, any request can get ' +
  '400 BAD_REQUEST (malformed HTTP), 408 REQUEST_TIMEOUT, 413 PAYLOAD_TOO_LARGE (over 64 KiB), ' +
  '415 UNSUPPORTED_MEDIA_TYPE, 431 HEADERS_TOO_LARGE, 500 INTERNAL, or 503 UNAVAILABLE while shutting down.';

const ERROR_SCHEMA = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' } },
      required: ['code', 'message'],
    },
  },
  required: ['error'],
};

/* The document is plain JSON; typing all of OpenAPI here would hide the few fields touched. */
type Json = Record<string, any>;

function describe(operation: Json, docs: RouteDocs) {
  operation.description = [`Auth: ${docs.auth}`, docs.description ?? operation.description].filter(Boolean).join('\n\n');

  for (const parameter of operation.parameters ?? []) {
    const example = docs.params?.[parameter.name];
    if (example) parameter.example = example;
  }
  const body = operation.requestBody?.content?.['application/json'];
  if (body && docs.request !== undefined) body.example = docs.request;

  operation.responses ??= {};
  for (const [status, example] of Object.entries(docs.ok)) {
    const response = (operation.responses[status] ??= {});
    if (example === null) {
      response.description = 'No content: the order is over and the caller already has its end.';
      delete response.content;
    } else if (typeof example === 'string') {
      response.description = 'Server-sent events. The stream stays open until the order is over.';
      response.content = { 'text/event-stream': { schema: { type: 'string' }, example } };
    } else {
      response.description = 'Success';
      response.content['application/json'].example = example;
    }
  }

  for (const [status, lines] of Object.entries(docs.errors ?? {})) {
    const examples = lines.map((line) => {
      const at = line.indexOf(': ');
      return { code: line.slice(0, at), message: line.slice(at + 2) };
    });
    const codes = [...new Set(examples.map((error) => error.code))];
    operation.responses[status] = {
      description: codes.join(' or '),
      content: {
        'application/json': {
          schema: ERROR_SCHEMA,
          examples: Object.fromEntries(
            examples.map((error, i) => [codes.length === lines.length ? error.code : `${error.code}_${i + 1}`, { value: { error } }]),
          ),
        },
      },
    };
  }
}

/** Routes that are not registered (the test hook, when off) are simply not in the document. */
export function addExamples<T extends object>(document: T): T {
  const copy = structuredClone(document) as Json;
  for (const [path, methods] of Object.entries<Json>(copy.paths ?? {})) {
    for (const [method, operation] of Object.entries<Json>(methods)) {
      const docs = ROUTES[`${method} ${path}`];
      if (docs) describe(operation, docs);
    }
  }
  return copy as T;
}
