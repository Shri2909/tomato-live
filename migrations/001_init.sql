-- Initial schema. Never edit after it has been applied; add a new file instead.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email         text UNIQUE,
  password_hash text,                       -- NULL for eval actors
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id  uuid PRIMARY KEY REFERENCES users(id),
  lat double precision NOT NULL CHECK (lat BETWEEN -85.05112878 AND 85.05112878),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180)
);

CREATE TABLE riders (
  id        uuid PRIMARY KEY REFERENCES users(id),
  capacity  integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 20),
  load      integer NOT NULL DEFAULT 0,     -- active orders + pending offers
  is_online boolean NOT NULL DEFAULT false,
  offline_since timestamptz,
  CONSTRAINT riders_load_range CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES restaurants(id),
  rider_id         uuid REFERENCES riders(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID','PAID')),
  total            integer NOT NULL CHECK (total > 0),
  items            jsonb NOT NULL,
  delivery_lat     double precision NOT NULL,
  delivery_lng     double precision NOT NULL,
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  paid_at          timestamptz,
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  cancel_reason    text,
  CONSTRAINT paid_before_accept
    CHECK (status NOT IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') OR payment_status = 'PAID'),
  CONSTRAINT rider_from_pickup
    CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX orders_waiting    ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_rider_open ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX orders_restaurant ON orders (restaurant_id);
CREATE INDEX orders_customer   ON orders (customer_id, created_at DESC);

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REVOKED','COMPLETED')),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
CREATE UNIQUE INDEX offers_one_pending  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_pending ON offers (rider_id)   WHERE status = 'PENDING';
CREATE INDEX offers_due           ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_history       ON offers (order_id, rider_id, created_at);

CREATE TABLE idempotency_keys (
  customer_id  uuid NOT NULL REFERENCES users(id),
  idem_key     text NOT NULL CHECK (length(idem_key) BETWEEN 1 AND 200),
  request_hash text NOT NULL,
  order_id     uuid REFERENCES orders(id),
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, idem_key)
);

CREATE TABLE payment_events (
  event_id    text PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  amount      integer NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_id    uuid,
  meta        jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_by_order ON order_events (order_id, id);
