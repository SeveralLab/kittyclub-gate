import express, { Request, Response, NextFunction } from "express";

const IPINFO_TOKEN = "your_ipinfo_token_here";
const ROBLOX_ASN = "AS22697"; // Roblox Corporation ASN

interface IpInfoResponse {
  ip: string;
  org?: string; // Format: "AS22697 Roblox Corporation"
  asn?: {
    asn: string;
    name: string;
  };
}

async function getRobloxASN(ip: string): Promise<{ isRoblox: boolean; org: string | null }> {
  const url = `https://ipinfo.io/${ip}?token=${IPINFO_TOKEN}`;

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`IPInfo API error: ${response.status} ${response.statusText}`);
  }

  const data: IpInfoResponse = await response.json();

  // org field format is "AS##### Organization Name"
  const org = data.org ?? null;
  const isRoblox = org?.startsWith(ROBLOX_ASN) ?? false;

  return { isRoblox, org };
}

function getClientIp(req: Request): string | null {
  // Check for IP forwarded by proxies/load balancers
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return (typeof forwarded === "string" ? forwarded : forwarded[0])
      .split(",")[0]
      .trim();
  }

  return req.socket.remoteAddress ?? null;
}

async function validateRobloxServer(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const clientIp = getClientIp(req);

  if (!clientIp) {
    res.status(400).json({ error: "Unable to determine client IP" });
    return;
  }

  // Skip validation for localhost in development
  if (clientIp === "127.0.0.1" || clientIp === "::1") {
    console.warn("Skipping ASN check for localhost");
    next();
    return;
  }

  try {
    const { isRoblox, org } = await getRobloxASN(clientIp);

    if (!isRoblox) {
      console.warn(`Rejected request from non-Roblox IP: ${clientIp} (org: ${org})`);
      res.status(403).json({
        error: "Forbidden",
        message: "Request must originate from a Roblox server",
      });
      return;
    }

    console.log(`Validated Roblox server request from IP: ${clientIp} (org: ${org})`);
    next();
  } catch (err) {
    console.error("ASN validation error:", err);
    res.status(500).json({ error: "Failed to validate request origin" });
  }
}

// --- Express App Setup ---

const app = express();
app.use(express.json());

// Apply Roblox validation middleware to all routes (or specific ones)
app.use(validateRobloxServer);

app.post("/roblox-webhook", (req: Request, res: Response) => {
  const body = req.body;
  console.log("Received from Roblox server:", body);

  res.status(200).json({
    success: true,
    message: "Request received from verified Roblox server",
    data: body,
  });
});

const PORT = process.env.PORT ?? 3000;
app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});