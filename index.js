const express = require("express");
const app = express();
const cors = require("cors");
require("dotenv").config();
const port = process.env.PORT || 3000;
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const crypto = require("crypto");

const stripe = require("stripe")(process.env.STRIPE_KEY);

const admin = require("firebase-admin");

const serviceAccount = require("./zap-shifts-serviceKey.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

// middlewares
app.use(express.json());
app.use(cors());

// verify token middleware user authentication
const verifyToken = async (req, res, next) => {
  // console.log("token verified-------------", req.headers.authorization);
  const token = req.headers.authorization;
  if (!token) {
    return res.status(401).send({ message: "unauthorized access" });
  }
  try {
    const idToken = token.split(" ")[1];
    const decoded = await admin.auth().verifyIdToken(idToken);
    console.log("decoded token info: ", decoded);
    req.decodedEmail = decoded.email;
    next();
  } catch (err) {
    return res.status(401).send({ message: "unauthorized access" });
  }
};

function generateTrackingId() {
  const prefix = "ZAP"; // your brand prefix
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, ""); // YYYYMMDD
  const random = crypto.randomBytes(3).toString("hex").toUpperCase(); // 6-char random hex

  return `${prefix}-${date}-${random}`;
}

const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.aczt7zj.mongodb.net/?appName=Cluster0`;

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    // Connect the client to the server	(optional starting in v4.7)
    await client.connect();

    // Collection ----------------
    const db = client.db("zap_shift_DB");
    const usersCollection = db.collection("users");
    const ridersCollection = db.collection("riders");
    const parcelsCollection = db.collection("parcels");
    const paymentsCollection = db.collection("payments");
    const trackingIdCollection = db.collection("trackings");

    // admin verify middleware
    const verifyAdmin = async (req, res, next) => {
      const email = req.decodedEmail;
      const query = { email: email };
      const user = await usersCollection.findOne(query);
      if (!user || user.role !== "admin") {
        return res.status(403).send({ message: "forbidden access" });
      }

      next();
    };

    // trackings APIs-----------------------

    const logTracking = async (trackingId, status) => {
      const log = {
        trackingId,
        status,
        details: status.split("-").join(" "),
        createdAt: new Date(),
      };
      const result = await trackingIdCollection.insertOne(log);
      return result;
    };

    // users APIs---------------------

    app.get("/users", verifyToken, async (req, res) => {
      const searchText = req.query.searchText;
      const query = {};
      if (searchText) {
        query.$or = [
          { displayName: { $regex: searchText, $options: "i" } },
          { email: { $regex: searchText, $options: "i" } },
        ];
      }

      const cursor = usersCollection
        .find(query)
        .sort({ createdAt: -1 })
        .limit(10);
      const result = await cursor.toArray();
      res.send(result);
    });

    app.get(
      "/users/:email/role",
      verifyToken,

      async (req, res) => {
        const email = req.params.email;
        const query = { email };
        const user = await usersCollection.findOne(query);
        res.send({ role: user?.role || "user" });
      }
    );

    app.post("/users", async (req, res) => {
      const user = req.body;
      user.createdAt = new Date();
      user.role = "user";
      const email = user.email;
      const userExist = await usersCollection.findOne({ email });
      if (userExist) {
        return res.send({ message: "User already exists" });
      }
      const result = await usersCollection.insertOne(user);
      res.send(result);
    });

    app.patch("/users/:id/role", verifyToken, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const roleInfo = req.body.role;
      const query = { _id: new ObjectId(id) };
      const update = {
        $set: { role: roleInfo },
      };
      const result = await usersCollection.updateOne(query, update);
      res.send(result);
    });

    // parcels APIs-------------
    app.get("/parcels", async (req, res) => {
      const query = {};
      const { email, deliveryStatus } = req.query;
      if (email) {
        query.senderEmail = email;
      }
      if (deliveryStatus) {
        query.deliveryStatus = deliveryStatus;
      }
      const options = { sort: { createdAt: -1 } };
      const cursor = parcelsCollection.find(query, options);
      const result = await cursor.toArray();
      res.send(result);
    });

    app.get("/parcels/rider", async (req, res) => {
      const { riderEmail, deliveryStatus } = req.query;
      const query = {};
      if (riderEmail) {
        query.riderEmail = riderEmail;
      }
      if (deliveryStatus !== "parcel-delivered") {
        query.deliveryStatus = {
          $nin: ["parcel-delivered"],
        };
      } else {
        query.deliveryStatus = deliveryStatus;
      }
      const cursor = parcelsCollection.find(query);
      const result = await cursor.toArray();
      res.send(result);
    });

    app.get("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await parcelsCollection.findOne(query);
      res.send(result);
    });

    app.get("/parcels/delivery-status/stats", async (req, res) => {
      const pipeline = [
        {
          $group: {
            _id: "$deliveryStatus",
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            status: "$_id",
            count: 1,
          },
        },
      ];
      const result = await parcelsCollection.aggregate(pipeline).toArray();
      res.send(result);
    });

    app.post("/parcels", async (req, res) => {
      const parcel = req.body;
      const trackingId = generateTrackingId();
      // parcel data
      parcel.createdAt = new Date();
      parcel.trackingId = trackingId;

      logTracking(trackingId, "parcel_created");
      const result = await parcelsCollection.insertOne(parcel);
      res.send(result);
    });

    app.delete("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await parcelsCollection.deleteOne(query);
      res.send(result);
    });

    app.patch("/parcels/:id", async (req, res) => {
      const { riderId, riderName, riderEmail, trackingId } = req.body;
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const update = {
        $set: {
          riderId: riderId,
          riderName: riderName,
          riderEmail: riderEmail,
          deliveryStatus: "assigned-rider",
        },
      };
      const result = await parcelsCollection.updateOne(query, update);
      // update rider work status to busy
      const riderQuery = { _id: new ObjectId(riderId) };
      const riderUpdate = {
        $set: {
          workStatus: "busy",
        },
      };
      await ridersCollection.updateOne(riderQuery, riderUpdate);
      logTracking(trackingId, "assigned-rider");
      res.send(result);
    });

    app.patch("/parcels/:id/status", async (req, res) => {
      const { deliveryStatus, riderId, trackingId } = req.body;
      const query = { _id: new ObjectId(req.params.id) };
      const update = {
        $set: {
          deliveryStatus: deliveryStatus,
        },
      };

      // 1. Update parcel status
      await parcelsCollection.updateOne(query, update);

      // 2. Log tracking update (very important)
      await logTracking(trackingId, deliveryStatus);

      // 3. If delivered, update rider status
      if (deliveryStatus === "parcel-delivered") {
        const riderQuery = { _id: new ObjectId(riderId) };
        const riderUpdate = {
          $set: {
            workStatus: "available",
          },
        };
        await ridersCollection.updateOne(riderQuery, riderUpdate);
      }

      // 4. Send only ONE response at end
      res.send({ success: true });
    });

    // payment related APIs---------------------

    app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      const amount = parseInt(paymentInfo.cost) * 100;
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            // Provide the exact Price ID (for example, price_1234) of the product you want to sell
            price_data: {
              currency: "BDT",
              unit_amount: amount,
              product_data: {
                name: paymentInfo.parcelName,
              },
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
      console.log(session);
      res.send({ url: session.url });
    });

    app.patch("/payment-success", async (req, res) => {
      try {
        const session = await stripe.checkout.sessions.retrieve(
          req.query.session_id
        );

        const transactionId = session.payment_intent;

        // CHECK IF PAYMENT ALREADY RECORDED
        const paymentExist = await paymentsCollection.findOne({
          transactionId,
        });

        if (paymentExist) {
          return res.send({
            success: true,
            message: "already exist",
            trackingId: paymentExist.trackingId,
            transactionId,
            amount: paymentExist.amount,
          });
        }

        const amountBDT = session.amount_total / 100;
        const trackingId = session.metadata.trackingId;

        // PROCESS PAYMENT ONLY IF PAID
        if (session.payment_status === "paid") {
          const parcelId = session.metadata.parcelId;

          // Update parcel info
          const result = await parcelsCollection.updateOne(
            { _id: new ObjectId(parcelId) },
            {
              $set: {
                paymentStatus: "paid",
                deliveryStatus: "pending-pickup",
                amount: amountBDT,
              },
            }
          );

          // Prepare payment info
          const payment = {
            amount: amountBDT,
            currency: session.currency,
            customerEmail: session.customer_email,
            parcelId: parcelId,
            trackingId: trackingId,
            parcelName: session.metadata.parcelName,
            transactionId: transactionId,
            paymentStatus: session.payment_status,
            paidAt: new Date(),
          };

          // Insert payment in DB
          const resultPayment = await paymentsCollection.insertOne(payment);

          // Log parcel tracking movement
          await logTracking(trackingId, "pending-pickup");

          return res.send({
            success: true,
            modifyParcel: result,
            trackingId,
            amount: amountBDT,
            parcelName: session.metadata.parcelName,
            transactionId,
            paymentInfo: resultPayment,
          });
        }

        // If not paid
        return res.send({ success: false });
      } catch (error) {
        console.error("Payment success error:", error);
        return res.status(500).send({
          success: false,
          message: "Server error processing payment",
        });
      }
    });

    app.get("/payments", verifyToken, async (req, res) => {
      const email = req.query.email;
      const query = {};

      if (email) {
        query.customerEmail = email;
        if (email !== req.decodedEmail) {
          return res.status(403).send({ message: "forbidden access" });
        }
      }

      const options = { sort: { paidAt: -1 } };
      const cursor = paymentsCollection.find(query, options);
      const result = await cursor.toArray();
      res.send(result);
    });

    // riders APIs---------------------

    app.get("/riders", async (req, res) => {
      const { status, district, workStatus } = req.query;
      const query = {};
      if (status) {
        query.status = status;
      }
      if (district) {
        query.riderDistrict = district;
      }
      if (workStatus) {
        query.workStatus = workStatus;
      }
      const cursor = ridersCollection.find(query);
      const result = await cursor.toArray();
      res.send(result);
    });

    app.get("/riders/delivery-per-day", async (req, res) => {
      const email = req.query.email;

      const pipeline = [
        {
          $match: {
            riderEmail: email,
            deliveryStatus: "parcel-delivered",
          },
        },
      ];
      const result = await parcelsCollection.aggregate(pipeline).toArray();
      res.send(result);
    });

    app.post("/riders", async (req, res) => {
      const rider = req.body;
      rider.status = "pending";
      rider.createdAt = new Date();

      const result = await ridersCollection.insertOne(rider);
      res.send(result);
    });

    app.patch("/riders/:id", verifyToken, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const status = req.body.status;
      const query = { _id: new ObjectId(id) };
      const update = {
        $set: {
          status: status,
          workStatus: "available",
        },
      };
      const result = await ridersCollection.updateOne(query, update);
      if (status === "approved") {
        const email = req.body.email;
        const userQuery = { email: email };
        const userUpdate = {
          $set: { role: "rider" },
        };
        await usersCollection.updateOne(userQuery, userUpdate);
      }
      res.send(result);
    });

    // trackings APIs----------------------

    app.get("/trackings/:trackingId/logs", async (req, res) => {
      const trackingId = req.params.trackingId;
      const query = { trackingId };
      const result = await trackingIdCollection.find(query).toArray();
      res.send(result);
    });
    // Send a ping to confirm a successful connection
    // await client.db("admin").command({ ping: 1 });
    // console.log(
    //   "Pinged your deployment. You successfully connected to MongoDB!"
    // );
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("Zap Shift running ....!");
});

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});
