TicketNest – Online Ticket Booking Platform (Server)
Express + MongoDB REST API for TicketNest, an online platform for booking bus, train, launch and flight tickets in Bangladesh.

Purpose:
Provide a secure backend for tickets, bookings, Stripe payments and user management, with JWT-protected routes and role checks (User, Vendor, Admin).
Live URL:

Server API: https://ticketnest-server.vercel.app
Client: https://ticketnest-client.vercel.app

Key features:
JWT security: tokens issued by BetterAuth on the client are verified here with jose; verifyUser, verifyVendor and verifyAdmin middleware protect routes

Tickets: public search by From/To, transport filter, price sorting and pagination; latest and advertised lists; vendor add / update / delete with ownership checks; admin approve / reject / advertise (max 6)

Bookings: create with quantity and departure checks, vendor accept / reject, user cancel while pending

Stripe payments: Checkout session, idempotent payment confirmation, ticket quantity reduction, transaction history

Admin tools: change user roles, mark vendors as fraud (their tickets are hidden and they cannot add tickets)

Security: secrets in environment variables, CORS limited to the client URL

