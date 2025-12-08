// -----------------------------
// Basic Imports & Config Setup
// -----------------------------
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
require("dotenv").config();

const app = express();
const port = process.env.PORT || 3000;

const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const stripe = require("stripe")(process.env.STRIPE_KEY);
const admin = require("firebase-admin");

// -----------------------------
// Firebase Admin Initialization
// -----------------------------
const decoded = Buffer.from(process.env.FB_SERVICE_KEY, "base64").toString(
  "utf8"
);
admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(decoded)),
});

// -----------------------------
// Middlewares
// -----------------------------
app.use(express.json());
app.use(cors());

// Auth Middleware
const verifyToken = async (req, res, next) => {
  const token = req.headers.authorization;
  if (!token) return res.status(401).send({ message: "unauthorized access" });

  try {
    const idToken = token.split(" ")[1];
    const decoded = await admin.auth().verifyIdToken(idToken);
    req.decodedEmail = decoded.email;
    next();
  } catch {
    return res.status(401).send({ message: "unauthorized access" });
  }
};

// -----------------------------
// Helpers
// -----------------------------
function generateTrackingId() {
  const prefix = "ZAP";
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const random = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}-${date}-${random}`;
}

// -----------------------------
// MongoDB Connection
// -----------------------------
const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.aczt7zj.mongodb.net/?appName=Cluster0`;

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

// -----------------------------
// Main Server Function
// -----------------------------
async function run() {
  try {
    await client.connect();

    // Collections
    const db = client.db("zap_shift_DB");
    const usersCollection = db.collection("users");
    const ridersCollection = db.collection("riders");
    const parcelsCollection = db.collection("parcels");
    const paymentsCollection = db.collection("payments");
    const trackingIdCollection = db.collection("trackings");

    // Admin Middleware
    const verifyAdmin = async (req, res, next) => {
      const user = await usersCollection.findOne({ email: req.decodedEmail });
      if (!user || user.role !== "admin")
        return res.status(403).send({ message: "forbidden access" });

      next();
    };

    // Tracking Log Helper
    const logTracking = async (trackingId, status) => {
      return trackingIdCollection.insertOne({
        trackingId,
        status,
        details: status.split("-").join(" "),
        createdAt: new Date(),
      });
    };

    // ============================================================
    // USERS API
    // ============================================================
    app.get("/users", verifyToken, async (req, res) => {
      const query = {};
      if (req.query.searchText) {
        query.$or = [
          { displayName: { $regex: req.query.searchText, $options: "i" } },
          { email: { $regex: req.query.searchText, $options: "i" } },
        ];
      }
      const result = await usersCollection
        .find(query)
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray();
      res.send(result);
    });

    app.get("/users/:email/role", verifyToken, async (req, res) => {
      const user = await usersCollection.findOne({ email: req.params.email });
      res.send({ role: user?.role || "user" });
    });

    app.post("/users", async (req, res) => {
      const user = req.body;
      user.createdAt = new Date();
      user.role = "user";

      const exists = await usersCollection.findOne({ email: user.email });
      if (exists) return res.send({ message: "User already exists" });

      const result = await usersCollection.insertOne(user);
      res.send(result);
    });

    app.patch("/users/:id/role", verifyToken, verifyAdmin, async (req, res) => {
      const result = await usersCollection.updateOne(
        { _id: new ObjectId(req.params.id) },
        { $set: { role: req.body.role } }
      );
      res.send(result);
    });

    // ============================================================
    // PARCELS API
    // ============================================================
    app.get("/parcels", async (req, res) => {
      const { email, deliveryStatus } = req.query;
      const query = {};

      if (email) query.senderEmail = email;
      if (deliveryStatus) query.deliveryStatus = deliveryStatus;

      const result = await parcelsCollection
        .find(query)
        .sort({ createdAt: -1 })
        .toArray();
      res.send(result);
    });

    app.post("/parcels", async (req, res) => {
      const parcel = req.body;
      parcel.createdAt = new Date();
      parcel.trackingId = generateTrackingId();

      await logTracking(parcel.trackingId, "parcel_created");
      const result = await parcelsCollection.insertOne(parcel);

      res.send(result);
    });

    app.patch("/parcels/:id", async (req, res) => {
      const { riderId, riderName, riderEmail, trackingId } = req.body;

      await parcelsCollection.updateOne(
        { _id: new ObjectId(req.params.id) },
        {
          $set: {
            riderId,
            riderName,
            riderEmail,
            deliveryStatus: "assigned-rider",
          },
        }
      );

      await ridersCollection.updateOne(
        { _id: new ObjectId(riderId) },
        { $set: { workStatus: "busy" } }
      );

      await logTracking(trackingId, "assigned-rider");
      res.send({ success: true });
    });

    app.patch("/parcels/:id/status", async (req, res) => {
      const { deliveryStatus, riderId, trackingId } = req.body;

      await parcelsCollection.updateOne(
        { _id: new ObjectId(req.params.id) },
        { $set: { deliveryStatus } }
      );

      await logTracking(trackingId, deliveryStatus);

      if (deliveryStatus === "parcel-delivered") {
        await ridersCollection.updateOne(
          { _id: new ObjectId(riderId) },
          { $set: { workStatus: "available" } }
        );
      }

      res.send({ success: true });
    });

    // ============================================================
    // PAYMENT API
    // ============================================================
    app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      const amount = parseInt(paymentInfo.cost) * 100;

      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: "BDT",
              unit_amount: amount,
              product_data: { name: paymentInfo.parcelName },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        customer_email: paymentInfo.senderEmail,
        metadata: {
          parcelId: paymentInfo.parcelId,
          parcelName: paymentInfo.parcelName,
          trackingId: paymentInfo.trackingId,
        },
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
      });

      res.send({ url: session.url });
    });

    app.patch("/payment-success", async (req, res) => {
      try {
        const session = await stripe.checkout.sessions.retrieve(
          req.query.session_id
        );
        const transactionId = session.payment_intent;

        const alreadyPaid = await paymentsCollection.findOne({ transactionId });
        if (alreadyPaid) {
          return res.send({
            success: true,
            message: "already exist",
            ...alreadyPaid,
          });
        }

        if (session.payment_status !== "paid") {
          return res.send({ success: false });
        }

        const amountBDT = session.amount_total / 100;

        await parcelsCollection.updateOne(
          { _id: new ObjectId(session.metadata.parcelId) },
          {
            $set: {
              paymentStatus: "paid",
              deliveryStatus: "pending-pickup",
              amount: amountBDT,
            },
          }
        );

        const payment = {
          amount: amountBDT,
          currency: session.currency,
          customerEmail: session.customer_email,
          parcelId: session.metadata.parcelId,
          trackingId: session.metadata.trackingId,
          parcelName: session.metadata.parcelName,
          transactionId,
          paymentStatus: session.payment_status,
          paidAt: new Date(),
        };

        const result = await paymentsCollection.insertOne(payment);

        await logTracking(session.metadata.trackingId, "pending-pickup");

        res.send({ success: true, payment });
      } catch (error) {
        res
          .status(500)
          .send({ success: false, message: "Server error processing payment" });
      }
    });

    // ============================================================
    // RIDERS API
    // ============================================================
    app.get("/riders", async (req, res) => {
      const query = {};

      if (req.query.status) query.status = req.query.status;
      if (req.query.district) query.riderDistrict = req.query.district;
      if (req.query.workStatus) query.workStatus = req.query.workStatus;

      const result = await ridersCollection.find(query).toArray();
      res.send(result);
    });

    app.post("/riders", async (req, res) => {
      const rider = req.body;
      rider.status = "pending";
      rider.createdAt = new Date();
      res.send(await ridersCollection.insertOne(rider));
    });

    app.patch("/riders/:id", verifyToken, verifyAdmin, async (req, res) => {
      const result = await ridersCollection.updateOne(
        { _id: new ObjectId(req.params.id) },
        { $set: { status: req.body.status, workStatus: "available" } }
      );

      if (req.body.status === "approved") {
        await usersCollection.updateOne(
          { email: req.body.email },
          { $set: { role: "rider" } }
        );
      }

      res.send(result);
    });

    // ============================================================
    // TRACKING API
    // ============================================================
    app.get("/trackings/:trackingId/logs", async (req, res) => {
      const result = await trackingIdCollection
        .find({ trackingId: req.params.trackingId })
        .toArray();
      res.send(result);
    });
  } finally {
  }
}

run().catch(console.dir);

// -----------------------------
// Root Endpoint
// -----------------------------
app.get("/", (req, res) => {
  res.send("Zap Shift running ....!");
});

// -----------------------------
// Start Server
// -----------------------------
app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});
