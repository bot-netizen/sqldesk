"""
SQLDesk stream demo: a small shop's events, on Kafka, in every format SQLDesk reads.

    orders       JSON                          read as: Automatic
    payments     Avro through the registry     read as: Automatic
    shipments    Protobuf through the registry read as: Automatic
    page_views   JSON Schema through the registry  read as: Automatic
    inventory    Avro, no registry header      read as: Avro, with inventory.avsc uploaded
    refunds      Protobuf, no registry header  read as: Protobuf, with refund.proto and
                                                common/money.proto uploaded, message
                                                sqldesk.demo.Refund

The events hang together: a payment is for an order produced a moment before,
a shipment is for an approved payment and moves through its statuses, a refund
is for a payment that went through, and stock falls as orders are placed and
is topped up when it runs low. So a query that joins two topics finds matches.

Settings, all from the environment:

    KAFKA_BOOTSTRAP       redpanda:9092
    SCHEMA_REGISTRY_URL   http://redpanda:8081
    DEMO_RATE             1.0   (a multiplier: 2 is twice as many events)
    DEMO_PARTITIONS       3
    DEMO_HTTP_PORT        8088  (serves the schema files; 0 turns it off)
"""

import datetime
import decimal
import http.server
import io
import json
import logging
import os
import random
import signal
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections import Counter, deque

import fastavro
from confluent_kafka import Producer
from confluent_kafka.admin import AdminClient, NewTopic
from google.protobuf.timestamp_pb2 import Timestamp

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMAS = os.path.join(HERE, "schemas")
sys.path.insert(0, os.path.join(HERE, "generated"))

import refund_pb2  # noqa: E402  (generated at build time from schemas/)
import shipment_pb2  # noqa: E402
from common import money_pb2  # noqa: E402

BOOTSTRAP = os.environ.get("KAFKA_BOOTSTRAP", "redpanda:9092")
REGISTRY = os.environ.get("SCHEMA_REGISTRY_URL", "http://redpanda:8081").rstrip("/")
RATE = float(os.environ.get("DEMO_RATE", "1.0"))
PARTITIONS = int(os.environ.get("DEMO_PARTITIONS", "3"))
HTTP_PORT = int(os.environ.get("DEMO_HTTP_PORT", "8088"))

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", stream=sys.stdout)
log = logging.getLogger("stream-demo")

TOPICS = ["orders", "payments", "shipments", "page_views", "inventory", "refunds"]

#: Events a second, before DEMO_RATE. Payments and shipments follow orders.
PER_SECOND = {"orders": 2.0, "page_views": 6.0, "inventory_tick": 0.5, "shipment_updates": 1.0, "refunds": 0.2}

CITIES = [
    ("Toronto", "CA", "CAD", "M5V"),
    ("Montreal", "CA", "CAD", "H2X"),
    ("Vancouver", "CA", "CAD", "V6B"),
    ("New York", "US", "USD", "10001"),
    ("Chicago", "US", "USD", "60601"),
    ("Austin", "US", "USD", "73301"),
    ("London", "GB", "GBP", "EC1A"),
    ("Berlin", "DE", "EUR", "10115"),
    ("Paris", "FR", "EUR", "75001"),
    ("Sydney", "AU", "AUD", "2000"),
]
CITY_WEIGHTS = [14, 8, 7, 16, 9, 6, 12, 10, 8, 10]

PRODUCTS = [
    ("SKU-1001", "Espresso machine", "kitchen", "289.00"),
    ("SKU-1002", "Burr grinder", "kitchen", "129.00"),
    ("SKU-1003", "Pour-over kettle", "kitchen", "64.50"),
    ("SKU-1004", "Cast iron pan", "kitchen", "49.99"),
    ("SKU-2001", "Running shoes", "apparel", "139.00"),
    ("SKU-2002", "Rain jacket", "apparel", "179.00"),
    ("SKU-2003", "Merino socks", "apparel", "18.00"),
    ("SKU-2004", "Wool beanie", "apparel", "24.00"),
    ("SKU-3001", "Noise-cancelling headphones", "electronics", "349.00"),
    ("SKU-3002", "USB-C charger", "electronics", "39.00"),
    ("SKU-3003", "Mechanical keyboard", "electronics", "159.00"),
    ("SKU-3004", "4K monitor", "electronics", "429.00"),
    ("SKU-4001", "Yoga mat", "outdoors", "59.00"),
    ("SKU-4002", "Trail backpack", "outdoors", "119.00"),
    ("SKU-4003", "Insulated bottle", "outdoors", "34.00"),
    ("SKU-4004", "Camping lantern", "outdoors", "44.00"),
]
WAREHOUSES = ["YYZ-1", "YVR-1", "NYC-2", "LHR-1"]
CHANNELS = ["web", "app", "store", "marketplace"]
PAGES = ["/", "/search", "/cart", "/checkout", "/account", "/deals"]
REFERRERS = ["direct", "google", "newsletter", "instagram", "partner", "tiktok"]


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def iso(moment):
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def millis(moment):
    return int(moment.timestamp() * 1000)


# -- the registry and the wire format -----------------------------------------


def register(subject, schema, kind):
    """The schema's id under `subject`, registering it if new. Waits for the registry."""
    body = {"schema": schema}
    if kind != "AVRO":
        body["schemaType"] = kind
    data = json.dumps(body).encode()
    while True:
        request = urllib.request.Request(
            "{}/subjects/{}/versions".format(REGISTRY, subject),
            data=data,
            method="POST",
            headers={"Content-Type": "application/vnd.schemaregistry.v1+json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=10) as answer:
                schema_id = json.loads(answer.read())["id"]
                log.info("registry: %s is schema %s (%s)", subject, schema_id, kind)
                return schema_id
        except urllib.error.HTTPError as e:
            log.error("registry refused %s: %s %s", subject, e.code, e.read()[:300])
            raise
        except (urllib.error.URLError, OSError) as e:
            log.info("waiting for the schema registry at %s (%s)", REGISTRY, e)
            time.sleep(3)


def framed(schema_id, payload, protobuf=False):
    """Confluent's wire format: a zero byte, the schema id, then (Protobuf) the message index."""
    head = b"\x00" + struct.pack(">I", schema_id)
    if protobuf:
        # The message's position in the .proto: [0], written as the single
        # byte 0 the format allows for the first message.
        head += b"\x00"
    return head + payload


def avro_bytes(schema, record):
    out = io.BytesIO()
    fastavro.schemaless_writer(out, schema, record)
    return out.getvalue()


# -- Kafka --------------------------------------------------------------------


def wait_for_kafka():
    admin = AdminClient({"bootstrap.servers": BOOTSTRAP})
    while True:
        try:
            admin.list_topics(timeout=5)
            return admin
        except Exception as e:  # noqa: BLE001 -- anything: the broker is not up yet
            log.info("waiting for Kafka at %s (%s)", BOOTSTRAP, e)
            time.sleep(3)


def create_topics(admin):
    existing = set(admin.list_topics(timeout=10).topics)
    wanted = [
        NewTopic(name, num_partitions=PARTITIONS, replication_factor=1) for name in TOPICS if name not in existing
    ]
    if not wanted:
        return
    for name, future in admin.create_topics(wanted).items():
        try:
            future.result()
            log.info("created topic %s", name)
        except Exception as e:  # noqa: BLE001 -- already there is fine
            log.info("topic %s: %s", name, e)


# -- the shop -----------------------------------------------------------------


class Shop:
    """The state the events share, so they refer to each other."""

    def __init__(self, producer, ids):
        self.producer = producer
        self.ids = ids
        self.sent = Counter()
        self.pending_payments = deque()  # (due, order)
        self.shipments = {}  # shipment_id -> state
        self.paid = deque(maxlen=2000)  # approved payments a refund may name
        self.stock = {(sku, wh): random.randint(40, 120) for sku, *_ in PRODUCTS for wh in WAREHOUSES}
        self.sessions = deque(maxlen=400)
        self.sale_until = 0.0
        self.payment_schema = fastavro.parse_schema(json.load(open(os.path.join(SCHEMAS, "payment.avsc"))))
        self.inventory_schema = fastavro.parse_schema(json.load(open(os.path.join(SCHEMAS, "inventory.avsc"))))

    def send(self, topic, key, value):
        self.producer.produce(topic, key=key.encode(), value=value)
        self.sent[topic] += 1
        self.producer.poll(0)

    # orders, JSON
    def order(self):
        city, country, currency, postal = random.choices(CITIES, CITY_WEIGHTS)[0]
        lines = random.choices(PRODUCTS, k=random.choices([1, 2, 3, 4], [55, 25, 12, 8])[0])
        total = sum(decimal.Decimal(price) * random.randint(1, 2) for _, _, _, price in lines)
        if random.random() < 0.15:
            total = (total * decimal.Decimal("0.85")).quantize(decimal.Decimal("0.01"))  # a discount code
        placed = now()
        order = {
            "order_id": "O-" + uuid.uuid4().hex[:10].upper(),
            "customer_id": "C-{}".format(random.randint(10000, 12999)),
            "channel": random.choices(CHANNELS, [50, 30, 12, 8])[0],
            "city": city,
            "country": country,
            "currency": currency,
            "item_count": len(lines),
            "first_sku": lines[0][0],
            "category": lines[0][2],
            "total": float(total),
            "discounted": total != sum(decimal.Decimal(p) for *_, p in lines),
            "flash_sale": time.time() < self.sale_until,
            "placed_at": iso(placed),
        }
        self.send("orders", order["order_id"], json.dumps(order).encode())
        # Its payment a few seconds later, and its stock now.
        self.pending_payments.append((time.time() + random.uniform(1, 6), order, postal))
        for sku, *_ in lines:
            self.stock_change(sku, random.choice(WAREHOUSES), -random.randint(1, 2))

    # payments, Avro through the registry
    def due_payments(self):
        while self.pending_payments and self.pending_payments[0][0] <= time.time():
            _, order, postal = self.pending_payments.popleft()
            method = random.choices(["CARD", "WALLET", "BANK_TRANSFER", "GIFT_CARD"], [62, 25, 9, 4])[0]
            status = "DECLINED" if random.random() < 0.07 else "APPROVED"
            record = {
                "payment_id": "P-" + uuid.uuid4().hex[:10].upper(),
                "order_id": order["order_id"],
                "method": method,
                "status": status,
                "amount": decimal.Decimal(str(order["total"])).quantize(decimal.Decimal("0.01")),
                "currency": order["currency"],
                "card": (
                    {
                        "brand": random.choice(["VISA", "MASTERCARD", "AMEX"]),
                        "last4": "{:04d}".format(random.randint(0, 9999)),
                    }
                    if method == "CARD"
                    else None
                ),
                "decline_reason": random.choice(["insufficient funds", "suspected fraud", "expired card"])
                if status == "DECLINED"
                else None,
                "processed_at": now(),
            }
            payload = framed(self.ids["payments"], avro_bytes(self.payment_schema, record))
            self.send("payments", record["payment_id"], payload)
            if status == "APPROVED":
                self.paid.append(record)
                self.ship(order, postal)

    # shipments, Protobuf through the registry
    def ship(self, order, postal):
        shipment = {
            "shipment_id": "S-" + uuid.uuid4().hex[:10].upper(),
            "order_id": order["order_id"],
            "carrier": random.choice(["UPS", "FEDEX", "DHL", "CANADA_POST" if order["country"] == "CA" else "UPS"]),
            "status": "LABEL_CREATED",
            "weight_kg": round(random.uniform(0.3, 18.0), 2),
            "city": order["city"],
            "country": order["country"],
            "postal": postal,
            "tags": [tag for tag in ("fragile", "gift", "express") if random.random() < 0.2],
        }
        self.shipments[shipment["shipment_id"]] = shipment
        self.send_shipment(shipment)

    def send_shipment(self, s):
        message = shipment_pb2.Shipment(
            shipment_id=s["shipment_id"],
            order_id=s["order_id"],
            carrier=shipment_pb2.Shipment.Carrier.Value(s["carrier"]),
            status=shipment_pb2.Shipment.Status.Value(s["status"]),
            weight_kg=s["weight_kg"],
            destination=shipment_pb2.Shipment.Address(city=s["city"], country=s["country"], postal_code=s["postal"]),
            tags=s["tags"],
            attributes={
                "warehouse": random.choice(WAREHOUSES),
                "service": "express" if "express" in s["tags"] else "ground",
            },
            updated_at=iso(now()),
        )
        payload = framed(self.ids["shipments"], message.SerializeToString(), protobuf=True)
        self.send("shipments", s["shipment_id"], payload)

    def advance_a_shipment(self):
        if not self.shipments:
            return
        shipment_id = random.choice(list(self.shipments))
        s = self.shipments[shipment_id]
        following = {
            "LABEL_CREATED": "IN_TRANSIT",
            "IN_TRANSIT": "DELAYED" if random.random() < 0.08 else "OUT_FOR_DELIVERY",
            "DELAYED": "IN_TRANSIT",
            "OUT_FOR_DELIVERY": "DELIVERED",
        }
        s["status"] = following.get(s["status"], "DELIVERED")
        self.send_shipment(s)
        if s["status"] == "DELIVERED":
            del self.shipments[shipment_id]
        while len(self.shipments) > 3000:  # never grow without bound
            self.shipments.pop(next(iter(self.shipments)))

    # page_views, JSON Schema through the registry
    def page_view(self):
        if not self.sessions or random.random() < 0.15:
            self.sessions.append(
                {
                    "session_id": uuid.uuid4().hex[:12],
                    "customer_id": "C-{}".format(random.randint(10000, 12999)) if random.random() < 0.6 else None,
                    "device": random.choices(["desktop", "mobile", "tablet"], [42, 50, 8])[0],
                    "country": random.choices(CITIES, CITY_WEIGHTS)[0][1],
                    "referrer": random.choices(REFERRERS, [30, 35, 10, 12, 8, 5])[0],
                }
            )
        session = random.choice(self.sessions)
        page = random.choice(PAGES + ["/product/" + random.choice(PRODUCTS)[0]] * 3)
        view = {
            "view_id": uuid.uuid4().hex[:16],
            "session_id": session["session_id"],
            "customer_id": session["customer_id"],
            "page": page,
            "referrer": session["referrer"],
            "device": session["device"],
            "country": session["country"],
            "duration_ms": int(random.lognormvariate(8.5, 0.9)),
            "viewed_at": iso(now()),
        }
        self.send("page_views", view["view_id"], framed(self.ids["page_views"], json.dumps(view).encode()))

    # inventory, Avro with no registry header
    def stock_change(self, sku, warehouse, change):
        level = self.stock[(sku, warehouse)] + change
        if level < 15:
            change += 100  # the reorder arrived
            level += 100
        self.stock[(sku, warehouse)] = level
        product = next(p for p in PRODUCTS if p[0] == sku)
        record = {
            "sku": sku,
            "product": product[1],
            "warehouse": warehouse,
            "on_hand": level,
            "change": change,
            "reorder_point": 15,
            "updated_at": now(),
        }
        self.send("inventory", "{}@{}".format(sku, warehouse), avro_bytes(self.inventory_schema, record))

    def stock_count(self):
        sku, warehouse = random.choice(list(self.stock))
        self.stock_change(sku, warehouse, random.choice([-1, 0, 1, 2]))

    # refunds, Protobuf with no registry header
    def refund(self):
        if not self.paid:
            return
        payment = random.choice(self.paid)
        partial = random.random() < 0.3
        amount = payment["amount"] * (decimal.Decimal("0.4") if partial else 1)
        refunded_at = Timestamp()
        refunded_at.FromDatetime(now())
        message = refund_pb2.Refund(
            refund_id="R-" + uuid.uuid4().hex[:10].upper(),
            payment_id=payment["payment_id"],
            order_id=payment["order_id"],
            reason=random.choice([1, 2, 3, 4]),
            amount=money_pb2.Money(currency=payment["currency"], minor_units=int(amount * 100)),
            partial=partial,
            refunded_at=refunded_at,
        )
        self.send("refunds", message.refund_id, message.SerializeToString())


# -- the schema files, over HTTP ----------------------------------------------


def serve_schemas():
    """The files a person uploads for the two topics without a registry, one click away."""

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=SCHEMAS, **kwargs)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("0.0.0.0", HTTP_PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log.info(
        "schema files at http://<this container>:%s/ (inventory.avsc, refund.proto, common/money.proto)", HTTP_PORT
    )


# -- the loop -----------------------------------------------------------------


def main():
    stopping = threading.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stopping.set())

    if HTTP_PORT:
        serve_schemas()
    admin = wait_for_kafka()
    create_topics(admin)
    ids = {
        "payments": register("payments-value", open(os.path.join(SCHEMAS, "payment.avsc")).read(), "AVRO"),
        "shipments": register("shipments-value", open(os.path.join(SCHEMAS, "shipment.proto")).read(), "PROTOBUF"),
        "page_views": register("page_views-value", open(os.path.join(SCHEMAS, "page_view.json")).read(), "JSON"),
    }
    producer = Producer({"bootstrap.servers": BOOTSTRAP, "linger.ms": 50, "compression.type": "lz4"})
    shop = Shop(producer, ids)
    log.info("producing to %s at %.1fx; topics: %s", BOOTSTRAP, RATE, ", ".join(TOPICS))

    owed = Counter()
    last, reported = time.time(), time.time()
    next_sale = time.time() + random.uniform(300, 600)
    while not stopping.is_set():
        time.sleep(0.1)
        moment = time.time()
        elapsed, last = moment - last, moment
        if moment >= next_sale:
            shop.sale_until = moment + 60
            next_sale = moment + random.uniform(480, 900)
            log.info("flash sale: three times the orders for a minute")
        boost = 3.0 if moment < shop.sale_until else 1.0
        for kind, per_second in PER_SECOND.items():
            owed[kind] += per_second * RATE * elapsed * (boost if kind == "orders" else 1.0)
        actions = {
            "orders": shop.order,
            "page_views": shop.page_view,
            "inventory_tick": shop.stock_count,
            "shipment_updates": shop.advance_a_shipment,
            "refunds": shop.refund,
        }
        for kind, action in actions.items():
            while owed[kind] >= 1:
                owed[kind] -= 1
                action()
        shop.due_payments()
        if moment - reported >= 30:
            log.info("sent in the last 30s: %s", ", ".join("{} {}".format(t, shop.sent[t]) for t in TOPICS))
            shop.sent.clear()
            reported = moment
    log.info("stopping; flushing what is queued")
    producer.flush(10)


if __name__ == "__main__":
    main()
