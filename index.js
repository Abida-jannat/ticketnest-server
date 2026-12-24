import dns from "node:dns";
import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import Stripe from "stripe";
import { MongoClient, ServerApiVersion, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

dotenv.config();

try {
  dns.setServers(["8.8.8.8", "8.8.4.4"]);
} catch {
  /* ignore on platforms that block it */
}

const app = express();
const port = process.env.PORT || 5000;
const CLIENT_URL = (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
const CURRENCY = (process.env.STRIPE_CURRENCY || "bdt").toLowerCase();

app.use(
  cors({
    origin: [CLIENT_URL, "http://localhost:3000"],
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization"],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  })
);
app.use(express.json());

// ---------------------------------------------------------------
// Database
// ---------------------------------------------------------------
if (!process.env.MONGODB_URI) {
  console.error("MONGODB_URI is missing from environment variables");
}

const client = new MongoClient(process.env.MONGODB_URI || "mongodb://localhost:27017", {
  serverApi: { version: ServerApiVersion.v1, strict: false, deprecationErrors: true },
});
const db = client.db("ticketnest_db");
const authDb = client.db(process.env.AUTH_DB_NAME || "ticketnest_db");

const ticketsCollection = db.collection("tickets");
const bookingsCollection = db.collection("bookings");
const paymentsCollection = db.collection("payments");
const usersCollection = authDb.collection("user");

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

let indexesReady;
const ensureIndexes = () => {
  if (!indexesReady) {
    indexesReady = paymentsCollection
      .createIndex({ sessionId: 1 }, { unique: true })
      .catch((e) => console.error("Index error:", e.message));
  }
  return indexesReady;
};

// ---------------------------------------------------------------
// Helpers & middleware
// ---------------------------------------------------------------
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isObjectId = (id) => ObjectId.isValid(id) && String(id).length === 24;

const fraudEmails = async () =>
  (await usersCollection.find({ isFraud: true }).project({ email: 1 }).toArray()).map((u) => u.email);

// JWT (issued by BetterAuth jwt plugin on the Next.js client, verified through its JWKS)
let jwks;
const getJwks = () => {
  if (!jwks) jwks = createRemoteJWKSet(new URL(`${CLIENT_URL}/api/auth/jwks`));
  return jwks;
};

const verifyJWT = async (req, res, next) => {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return fail(res, 401, "Unauthorized: token missing.");

    const { payload } = await jwtVerify(token, getJwks());
    if (!payload?.email) return fail(res, 401, "Unauthorized: invalid token.");

    // Always trust the DB (not the token) for role/fraud flags
    const user = await usersCollection.findOne({ email: payload.email });
    if (!user) return fail(res, 401, "Unauthorized: user not found.");

    req.user = user;
    next();
  } catch (error) {
    console.error("JWT error:", error.code || error.message);
    return fail(res, 401, "Unauthorized: invalid or expired token.");
  }
};

const requireRole =
  (...roles) =>
  (req, res, next) => {
    const role = req.user?.role || "user";
    if (!roles.includes(role)) return fail(res, 403, "Forbidden: insufficient permissions.");
    next();
  };

const verifyAdmin = requireRole("admin");
const verifyVendor = requireRole("vendor");
const verifyUser = requireRole("user");

// ---------------------------------------------------------------
// Root
// ---------------------------------------------------------------
app.get("/", (req, res) => res.send("TicketNest Server is running!"));

// ---------------------------------------------------------------
// Public ticket routes
// ---------------------------------------------------------------
const approvedFilter = async () => {
  const frauds = await fraudEmails();
  return { verificationStatus: "approved", vendorEmail: { $nin: frauds } };
};

// All Tickets page: search (from/to), filter (type), sort (price), pagination
app.get("/api/tickets/approved", async (req, res) => {
  try {
    const { from, to, type, sort, page = 1, limit = 9 } = req.query;
    const query = await approvedFilter();

    if (from) query.from = { $regex: escapeRegex(from.trim()), $options: "i" };
    if (to) query.to = { $regex: escapeRegex(to.trim()), $options: "i" };
    if (type && type !== "all") query.transportType = { $regex: `^${escapeRegex(type.trim())}$`, $options: "i" };

    const sortStage =
      sort === "price_asc" ? { price: 1 } : sort === "price_desc" ? { price: -1 } : { createdAt: -1 };

    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(24, Math.max(1, parseInt(limit) || 9));

    const [tickets, total] = await Promise.all([
      ticketsCollection
        .find(query)
        .sort(sortStage)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .toArray(),
      ticketsCollection.countDocuments(query),
    ]);

    res.json({
      success: true,
      tickets,
      total,
      page: pageNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    });
  } catch (error) {
    console.error("Fetch approved tickets error:", error);
    fail(res, 500, "Failed to fetch approved tickets.");
  }
});

app.get("/api/tickets/advertised", async (req, res) => {
  try {
    const query = { ...(await approvedFilter()), isAdvertised: true };
    const tickets = await ticketsCollection.find(query).sort({ updatedAt: -1 }).limit(6).toArray();
    res.json({ success: true, tickets });
  } catch (error) {
    console.error("Fetch advertised tickets error:", error);
    fail(res, 500, "Failed to fetch advertised tickets.");
  }
});

app.get("/api/tickets/latest", async (req, res) => {
  try {
    const query = await approvedFilter();
    const tickets = await ticketsCollection.find(query).sort({ createdAt: -1 }).limit(8).toArray();
    res.json({ success: true, tickets });
  } catch (error) {
    console.error("Fetch latest tickets error:", error);
    fail(res, 500, "Failed to fetch latest tickets.");
  }
});

// ---------------------------------------------------------------
// Vendor ticket routes
// ---------------------------------------------------------------
app.get("/api/tickets/vendor", verifyJWT, verifyVendor, async (req, res) => {
  try {
    const tickets = await ticketsCollection
      .find({ vendorEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ success: true, tickets });
  } catch (error) {
    console.error("Fetch vendor tickets error:", error);
    fail(res, 500, "Failed to fetch vendor tickets.");
  }
});

const validateTicketBody = (body) => {
  const { title, from, to, transportType, price, quantity, departureDateTime } = body;
  if (!title || !from || !to || !transportType || price === undefined || quantity === undefined || !departureDateTime) {
    return "Please provide all required fields.";
  }
  if (!(Number(price) > 0)) return "Price must be greater than 0.";
  if (!(Number.isInteger(Number(quantity)) && Number(quantity) > 0)) return "Quantity must be a positive whole number.";
  const d = new Date(departureDateTime);
  if (Number.isNaN(d.getTime())) return "Invalid departure date.";
  if (d.getTime() <= Date.now()) return "Departure date must be in the future.";
  return null;
};

app.post("/api/tickets", verifyJWT, verifyVendor, async (req, res) => {
  try {
    if (req.user.isFraud === true) return fail(res, 403, "Fraud vendors cannot add new tickets.");
    const err = validateTicketBody(req.body);
    if (err) return fail(res, 400, err);

    const { title, from, to, transportType, price, quantity, departureDateTime, perks, image } = req.body;
    const newTicket = {
      title: title.trim(),
      from: from.trim(),
      to: to.trim(),
      transportType: transportType.trim(),
      price: Number(price),
      quantity: Number(quantity),
      departureDateTime: new Date(departureDateTime),
      perks: Array.isArray(perks) ? perks : [],
      image: image || "",
      vendorName: req.user.name,
      vendorEmail: req.user.email,
      verificationStatus: "pending",
      isAdvertised: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await ticketsCollection.insertOne(newTicket);
    res.status(201).json({ success: true, message: "Ticket added successfully.", ticketId: result.insertedId });
  } catch (error) {
    console.error("Add ticket error:", error);
    fail(res, 500, "Failed to add ticket.");
  }
});

app.patch("/api/tickets/:id/status", verifyJWT, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { verificationStatus } = req.body;
    if (!isObjectId(id)) return fail(res, 400, "Invalid ticket ID.");
    if (!["pending", "approved", "rejected"].includes(verificationStatus)) {
      return fail(res, 400, "Invalid verification status.");
    }
    const ticket = await ticketsCollection.findOne({ _id: new ObjectId(id) });
    if (!ticket) return fail(res, 404, "Ticket not found.");

    const $set = { verificationStatus, updatedAt: new Date() };
    if (verificationStatus !== "approved") $set.isAdvertised = false;
    await ticketsCollection.updateOne({ _id: ticket._id }, { $set });
    res.json({ success: true, message: "Ticket status updated successfully." });
  } catch (error) {
    console.error("Update ticket status error:", error);
    fail(res, 500, "Failed to update ticket status.");
  }
});

app.patch("/api/tickets/:id/advertise", verifyJWT, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { isAdvertised } = req.body;
    if (!isObjectId(id)) return fail(res, 400, "Invalid ticket ID.");
    if (typeof isAdvertised !== "boolean") return fail(res, 400, "isAdvertised must be true or false.");

    const ticket = await ticketsCollection.findOne({ _id: new ObjectId(id) });
    if (!ticket) return fail(res, 404, "Ticket not found.");
    if (ticket.verificationStatus !== "approved") return fail(res, 400, "Only approved tickets can be advertised.");

    const vendor = await usersCollection.findOne({ email: ticket.vendorEmail });
    if (vendor?.isFraud === true) return fail(res, 403, "Tickets from fraudulent vendors cannot be advertised.");

    if (isAdvertised && ticket.isAdvertised !== true) {
      const frauds = await fraudEmails();
      const count = await ticketsCollection.countDocuments({
        verificationStatus: "approved",
        isAdvertised: true,
        vendorEmail: { $nin: frauds },
      });
      if (count >= 6) return fail(res, 400, "You can advertise a maximum of 6 tickets at a time.");
    }

    await ticketsCollection.updateOne({ _id: ticket._id }, { $set: { isAdvertised, updatedAt: new Date() } });
    res.json({
      success: true,
      message: isAdvertised ? "Ticket advertised successfully." : "Ticket unadvertised successfully.",
    });
  } catch (error) {
    console.error("Advertise ticket error:", error);
    fail(res, 500, "Failed to update advertisement status.");
  }
});

// Admin: all tickets
app.get("/api/tickets", verifyJWT, verifyAdmin, async (req, res) => {
  try {
    const tickets = await ticketsCollection.find({}).sort({ createdAt: -1 }).toArray();
    res.json({ success: true, tickets });
  } catch (error) {
    console.error("Fetch tickets error:", error);
    fail(res, 500, "Failed to fetch tickets.");
  }
});

// Ticket details (protected)
app.get("/api/tickets/:id", verifyJWT, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return fail(res, 400, "Invalid ticket ID.");
    const ticket = await ticketsCollection.findOne({ _id: new ObjectId(id) });
    if (!ticket) return fail(res, 404, "Ticket not found.");

    const isOwner = ticket.vendorEmail === req.user.email;
    const isAdmin = req.user.role === "admin";
    if (!isOwner && !isAdmin) {
      const vendor = await usersCollection.findOne({ email: ticket.vendorEmail });
      if (ticket.verificationStatus !== "approved" || vendor?.isFraud === true) {
        return fail(res, 404, "Ticket not found.");
      }
    }
    res.json({ success: true, ticket });
  } catch (error) {
    console.error("Fetch ticket error:", error);
    fail(res, 500, "Failed to fetch ticket.");
  }
});

app.patch("/api/tickets/:id", verifyJWT, verifyVendor, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return fail(res, 400, "Invalid ticket ID.");
    if (req.user.isFraud === true) return fail(res, 403, "Fraud vendors cannot edit tickets.");

    const ticket = await ticketsCollection.findOne({ _id: new ObjectId(id) });
    if (!ticket) return fail(res, 404, "Ticket not found.");
    if (ticket.vendorEmail !== req.user.email) return fail(res, 403, "You are not allowed to edit this ticket.");
    if (ticket.verificationStatus === "rejected") return fail(res, 403, "Rejected tickets cannot be edited.");

    const err = validateTicketBody(req.body);
    if (err) return fail(res, 400, err);

    const { title, from, to, transportType, price, quantity, departureDateTime, perks, image } = req.body;
    await ticketsCollection.updateOne(
      { _id: ticket._id },
      {
        $set: {
          title: title.trim(),
          from: from.trim(),
          to: to.trim(),
          transportType: transportType.trim(),
          price: Number(price),
          quantity: Number(quantity),
          departureDateTime: new Date(departureDateTime),
          perks: Array.isArray(perks) ? perks : [],
          image: image || ticket.image || "",
          updatedAt: new Date(),
        },
      }
    );
    res.json({ success: true, message: "Ticket updated successfully." });
  } catch (error) {
    console.error("Edit ticket error:", error);
    fail(res, 500, "Failed to update ticket.");
  }
});

app.delete("/api/tickets/:id", verifyJWT, verifyVendor, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return fail(res, 400, "Invalid ticket ID.");
    if (req.user.isFraud === true) return fail(res, 403, "Fraud vendors cannot delete tickets.");

    const ticket = await ticketsCollection.findOne({ _id: new ObjectId(id) });
    if (!ticket) return fail(res, 404, "Ticket not found.");
    if (ticket.vendorEmail !== req.user.email) return fail(res, 403, "You are not allowed to delete this ticket.");
    if (ticket.verificationStatus === "rejected") return fail(res, 403, "Rejected tickets cannot be deleted.");

    await ticketsCollection.deleteOne({ _id: ticket._id });
    res.json({ success: true, message: "Ticket deleted successfully." });
  } catch (error) {
    console.error("Delete ticket error:", error);
    fail(res, 500, "Failed to delete ticket.");
  }
});

// ---------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------
app.post("/api/bookings", verifyJWT, verifyUser, async (req, res) => {
  try {
    const { ticketId, quantity } = req.body;
    if (!ticketId || !quantity) return fail(res, 400, "Ticket and quantity are required.");
    if (!isObjectId(ticketId)) return fail(res, 400, "Invalid ticket ID.");

    const bookingQuantity = Number(quantity);
    if (!Number.isInteger(bookingQuantity) || bookingQuantity <= 0) {
      return fail(res, 400, "Booking quantity must be a positive whole number.");
    }

    const ticket = await ticketsCollection.findOne({ _id: new ObjectId(ticketId) });
    if (!ticket) return fail(res, 404, "Ticket not found.");
    if (ticket.verificationStatus !== "approved") return fail(res, 403, "Only approved tickets can be booked.");

    const vendor = await usersCollection.findOne({ email: ticket.vendorEmail });
    if (vendor?.isFraud === true) return fail(res, 403, "Tickets from fraudulent vendors cannot be booked.");

    const departureDate = new Date(ticket.departureDateTime);
    if (Number.isNaN(departureDate.getTime()) || departureDate.getTime() <= Date.now()) {
      return fail(res, 400, "This ticket has already departed.");
    }
    if (ticket.quantity <= 0) return fail(res, 400, "This ticket is sold out.");
    if (bookingQuantity > ticket.quantity) return fail(res, 400, "Booking quantity cannot exceed available tickets.");

    const unitPrice = Number(ticket.price);
    const booking = {
      ticketId: ticket._id,
      ticketTitle: ticket.title,
      image: ticket.image || "",
      from: ticket.from,
      to: ticket.to,
      transportType: ticket.transportType || "",
      unitPrice,
      quantity: bookingQuantity,
      totalPrice: unitPrice * bookingQuantity,
      departureDateTime: departureDate,
      vendorName: ticket.vendorName,
      vendorEmail: ticket.vendorEmail,
      userName: req.user.name,
      userEmail: req.user.email,
      status: "pending",
      paymentStatus: "unpaid",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await bookingsCollection.insertOne(booking);
    res.status(201).json({ success: true, message: "Booking request created successfully.", bookingId: result.insertedId });
  } catch (error) {
    console.error("Create booking error:", error);
    fail(res, 500, "Failed to create booking.");
  }
});

app.get("/api/bookings/user", verifyJWT, async (req, res) => {
  try {
    const bookings = await bookingsCollection.find({ userEmail: req.user.email }).sort({ createdAt: -1 }).toArray();
    res.json({ success: true, bookings });
  } catch (error) {
    console.error("Fetch user bookings error:", error);
    fail(res, 500, "Failed to fetch user bookings.");
  }
});

app.get("/api/bookings/vendor", verifyJWT, verifyVendor, async (req, res) => {
  try {
    const bookings = await bookingsCollection.find({ vendorEmail: req.user.email }).sort({ createdAt: -1 }).toArray();
    res.json({ success: true, bookings });
  } catch (error) {
    console.error("Fetch vendor bookings error:", error);
    fail(res, 500, "Failed to fetch vendor bookings.");
  }
});

app.patch("/api/bookings/:id/status", verifyJWT, verifyVendor, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!isObjectId(id)) return fail(res, 400, "Invalid booking ID.");
    if (!["accepted", "rejected"].includes(status)) return fail(res, 400, "Invalid booking status.");
    if (req.user.isFraud === true) return fail(res, 403, "Fraud vendors cannot process bookings.");

    const booking = await bookingsCollection.findOne({ _id: new ObjectId(id) });
    if (!booking) return fail(res, 404, "Booking not found.");
    if (booking.vendorEmail !== req.user.email) return fail(res, 403, "This booking does not belong to you.");
    if (booking.status !== "pending") return fail(res, 400, "This booking has already been processed.");

    if (status === "accepted") {
      const ticket = await ticketsCollection.findOne({ _id: booking.ticketId });
      if (!ticket) return fail(res, 404, "Ticket not found.");
      if (new Date(ticket.departureDateTime).getTime() <= Date.now()) return fail(res, 400, "This ticket has already departed.");
      if (ticket.quantity < booking.quantity) return fail(res, 400, "Not enough tickets available.");
    }

    await bookingsCollection.updateOne({ _id: booking._id }, { $set: { status, updatedAt: new Date() } });
    res.json({
      success: true,
      message: status === "accepted" ? "Booking accepted successfully." : "Booking rejected successfully.",
    });
  } catch (error) {
    console.error("Update booking status error:", error);
    fail(res, 500, "Failed to update booking status.");
  }
});

// Cancel booking (only while still pending)
app.delete("/api/bookings/:id", verifyJWT, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return fail(res, 400, "Invalid booking ID.");
    const booking = await bookingsCollection.findOne({ _id: new ObjectId(id) });
    if (!booking) return fail(res, 404, "Booking not found.");
    if (booking.userEmail !== req.user.email) return fail(res, 403, "This booking does not belong to you.");
    if (booking.status !== "pending") return fail(res, 400, "Only pending bookings can be cancelled.");
    await bookingsCollection.deleteOne({ _id: booking._id });
    res.json({ success: true, message: "Booking cancelled." });
  } catch (error) {
    console.error("Cancel booking error:", error);
    fail(res, 500, "Failed to cancel booking.");
  }
});

// ---------------------------------------------------------------
// Payments (Stripe)
// ---------------------------------------------------------------
app.post("/api/payments/create-checkout-session", verifyJWT, verifyUser, async (req, res) => {
  try {
    if (!stripe) return fail(res, 500, "Stripe is not configured on the server.");
    const { bookingId } = req.body;
    if (!isObjectId(bookingId)) return fail(res, 400, "Invalid booking ID.");

    const booking = await bookingsCollection.findOne({ _id: new ObjectId(bookingId) });
    if (!booking) return fail(res, 404, "Booking not found.");
    if (booking.userEmail !== req.user.email) return fail(res, 403, "This booking does not belong to you.");
    if (booking.status !== "accepted") return fail(res, 400, "Booking has not been accepted by the vendor.");
    if (new Date(booking.departureDateTime).getTime() <= Date.now()) {
      return fail(res, 400, "Payment is not allowed because the departure time has passed.");
    }

    const ticket = await ticketsCollection.findOne({ _id: booking.ticketId });
    if (!ticket || ticket.quantity < booking.quantity) return fail(res, 400, "Not enough tickets available.");

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: booking.userEmail,
      line_items: [
        {
          quantity: booking.quantity,
          price_data: {
            currency: CURRENCY,
            unit_amount: Math.round(Number(booking.unitPrice) * 100),
            product_data: {
              name: booking.ticketTitle,
              description: `${booking.from} → ${booking.to}`,
            },
          },
        },
      ],
      metadata: { bookingId: String(booking._id) },
      success_url: `${CLIENT_URL}/dashboard/user/booked-tickets?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${CLIENT_URL}/dashboard/user/booked-tickets?payment=cancelled`,
    });

    res.json({ success: true, url: session.url });
  } catch (error) {
    console.error("Checkout session error:", error);
    fail(res, 500, error.message || "Failed to create checkout session.");
  }
});

// Called by the client after Stripe redirects back. Idempotent.
app.post("/api/payments/confirm", verifyJWT, async (req, res) => {
  try {
    if (!stripe) return fail(res, 500, "Stripe is not configured on the server.");
    const { sessionId } = req.body;
    if (!sessionId) return fail(res, 400, "Session ID is required.");
    await ensureIndexes();

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status !== "paid") return fail(res, 400, "Payment has not been completed.");

    const bookingId = session.metadata?.bookingId;
    if (!isObjectId(bookingId)) return fail(res, 400, "Invalid payment session.");

    const booking = await bookingsCollection.findOne({ _id: new ObjectId(bookingId) });
    if (!booking) return fail(res, 404, "Booking not found.");
    if (booking.userEmail !== req.user.email) return fail(res, 403, "This payment does not belong to you.");

    const existing = await paymentsCollection.findOne({ sessionId });
    if (existing) return res.json({ success: true, message: "Payment already recorded." });

    try {
      await paymentsCollection.insertOne({
        sessionId,
        transactionId: session.payment_intent || sessionId,
        bookingId: booking._id,
        ticketId: booking.ticketId,
        ticketTitle: booking.ticketTitle,
        quantity: booking.quantity,
        amount: session.amount_total / 100,
        currency: session.currency,
        userEmail: booking.userEmail,
        vendorEmail: booking.vendorEmail,
        paymentDate: new Date(),
      });
    } catch (e) {
      if (e.code === 11000) return res.json({ success: true, message: "Payment already recorded." });
      throw e;
    }

    await bookingsCollection.updateOne(
      { _id: booking._id },
      { $set: { status: "paid", paymentStatus: "paid", paidAt: new Date(), updatedAt: new Date() } }
    );

    // Reduce ticket quantity (never below zero)
    const ticket = await ticketsCollection.findOne({ _id: booking.ticketId });
    if (ticket) {
      await ticketsCollection.updateOne(
        { _id: ticket._id },
        { $set: { quantity: Math.max(0, ticket.quantity - booking.quantity), updatedAt: new Date() } }
      );
    }

    res.json({ success: true, message: "Payment successful." });
  } catch (error) {
    console.error("Confirm payment error:", error);
    fail(res, 500, "Failed to confirm payment.");
  }
});

app.get("/api/payments/user", verifyJWT, async (req, res) => {
  try {
    const payments = await paymentsCollection.find({ userEmail: req.user.email }).sort({ paymentDate: -1 }).toArray();
    res.json({ success: true, payments });
  } catch (error) {
    console.error("Fetch payments error:", error);
    fail(res, 500, "Failed to fetch transactions.");
  }
});

// ---------------------------------------------------------------
// Users (admin)
// ---------------------------------------------------------------
app.get("/api/users", verifyJWT, verifyAdmin, async (req, res) => {
  try {
    const users = await usersCollection
      .find({})
      .project({ name: 1, email: 1, role: 1, isFraud: 1, image: 1, createdAt: 1 })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ success: true, users });
  } catch (error) {
    console.error("Fetch users error:", error);
    fail(res, 500, "Failed to fetch users.");
  }
});

app.patch("/api/users/:id/role", verifyJWT, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body;
    if (!isObjectId(id)) return fail(res, 400, "Invalid user ID.");
    if (!["user", "admin", "vendor"].includes(role)) return fail(res, 400, "Invalid role.");
    const user = await usersCollection.findOne({ _id: new ObjectId(id) });
    if (!user) return fail(res, 404, "User not found.");
    await usersCollection.updateOne({ _id: user._id }, { $set: { role, updatedAt: new Date() } });
    res.json({ success: true, message: `User role changed to ${role}.` });
  } catch (error) {
    console.error("Change user role error:", error);
    fail(res, 500, "Failed to update user role.");
  }
});

app.patch("/api/users/:id/fraud", verifyJWT, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { isFraud } = req.body;
    if (!isObjectId(id)) return fail(res, 400, "Invalid user ID.");
    if (typeof isFraud !== "boolean") return fail(res, 400, "isFraud must be true or false.");
    const user = await usersCollection.findOne({ _id: new ObjectId(id) });
    if (!user) return fail(res, 404, "User not found.");
    if (user.role !== "vendor") return fail(res, 400, "Only vendors can be marked as fraud.");

    await usersCollection.updateOne({ _id: user._id }, { $set: { isFraud, updatedAt: new Date() } });
    if (isFraud) {
      await ticketsCollection.updateMany(
        { vendorEmail: user.email },
        { $set: { isAdvertised: false, updatedAt: new Date() } }
      );
    }
    res.json({
      success: true,
      message: isFraud ? "Vendor marked as fraud successfully." : "Fraud status removed successfully.",
    });
  } catch (error) {
    console.error("Fraud update error:", error);
    fail(res, 500, "Failed to update fraud status.");
  }
});

// ---------------------------------------------------------------
// 404 + start
// ---------------------------------------------------------------
app.use((req, res) => fail(res, 404, "Route not found."));

if (!process.env.VERCEL) {
  app.listen(port, () => console.log(`TicketNest server running on port ${port}`));
}

export default app;
