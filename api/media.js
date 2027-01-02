// api/media.js
import crypto from "crypto";

export const config = {
  api: {
    bodyParser: false,
  },
};

const LIMITS = {
  image: 6 * 1024 * 1024,  // 6 MB
  video: 45 * 1024 * 1024, // 45 MB
};

function getProviderStatus() {
  const hasImageKit = Boolean(
    process.env.IMAGEKIT_PRIVATE_KEY &&
      process.env.IMAGEKIT_PUBLIC_KEY &&
      process.env.IMAGEKIT_URL_ENDPOINT
  );

  const hasCloudinary = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );

  return { hasImageKit, hasCloudinary };
}

function detectKind(mime, requestedType) {
  const m = String(mime || "").toLowerCase();
  if (requestedType === "video" || m.startsWith("video/")) return "video";
  return "image";
}

function getFolder(kind, purpose) {
  const map = {
    avatar: "plivqo/avatars",
    cover: "plivqo/covers",
    mini: "plivqo/minis",
  };
  return map[purpose] || (kind === "video" ? "plivqo/videos" : "plivqo/images");
}

async function uploadToImageKit(buffer, mime, fileName, folder) {
  const auth = Buffer.from(`${process.env.IMAGEKIT_PRIVATE_KEY}:`).toString("base64");
  const safeName = fileName || `upload_${Date.now()}.jpg`;
  const fileBlob = new Blob([buffer], { type: mime || "image/jpeg" });

  const body = new FormData();
  body.append("file", fileBlob, safeName);
  body.append("fileName", safeName);
  body.append("folder", `/${folder}`);
  body.append("useUniqueFileName", "true");

  const res = await fetch("https://upload.imagekit.io/api/v1/files/upload", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}` },
    body,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.url) {
    throw new Error(data?.message || `ImageKit upload failed (${res.status})`);
  }

  return {
    provider: "imagekit",
    url: data.url,
    file_id: data.fileId || "",
    bytes: Number(data.size || buffer.length),
  };
}

async function uploadToCloudinaryRest(buffer, mime, kind, folder) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  const timestamp = Math.floor(Date.now() / 1000);

  const paramsToSign = `folder=${folder}&timestamp=${timestamp}`;
  const signature = crypto
    .createHash("sha1")
    .update(paramsToSign + apiSecret)
    .digest("hex");

  const safeName = `${crypto.randomUUID()}.${kind === "video" ? "mp4" : "jpg"}`;
  const fileBlob = new Blob([buffer], {
    type: mime || (kind === "video" ? "video/mp4" : "image/jpeg"),
  });

  const body = new FormData();
  body.append("file", fileBlob, safeName);
  body.append("api_key", apiKey);
  body.append("timestamp", String(timestamp));
  body.append("signature", signature);
  body.append("folder", folder);

  const endpoint = `https://api.cloudinary.com/v1_1/${cloudName}/${kind}/upload`;
  const res = await fetch(endpoint, { method: "POST", body });
  const data = await res.json().catch(() => ({}));

  if (!res.ok || !data?.secure_url) {
    throw new Error(data?.error?.message || `Cloudinary upload failed (${res.status})`);
  }

  return {
    provider: "cloudinary",
    url: data.secure_url,
    public_id: data.public_id || "",
    bytes: Number(data.bytes || buffer.length),
  };
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const contentType = String(req.headers["content-type"] || "");
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return res.status(400).json({ error: "Expected multipart/form-data" });
    }

    const rawBody = await readRawBody(req);
    const protocol = req.headers["x-forwarded-proto"] || "https";
    const host = req.headers.host || "localhost";
    const webReq = new Request(`${protocol}://${host}${req.url || "/api/media"}`, {
      method: req.method,
      headers: { "content-type": contentType },
      body: rawBody,
    });

    const formData = await webReq.formData();
    const file = formData.get("file");

    if (!file || typeof file.arrayBuffer !== "function") {
      return res.status(400).json({ error: "No file found" });
    }

    const requestedType = String(formData.get("type") || "").toLowerCase();
    const purpose = String(formData.get("purpose") || "").toLowerCase();
    const providerPref = String(formData.get("provider") || "auto").toLowerCase();

    const kind = detectKind(file.type, requestedType);
    if (file.size > LIMITS[kind]) {
      return res.status(413).json({ error: `File too large for ${kind}` });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const folder = getFolder(kind, purpose);
    const safeName = `${crypto.randomUUID()}_${String(file.name || kind).replace(/[^a-zA-Z0-9._-]/g, "_")}`;

    const { hasImageKit, hasCloudinary } = getProviderStatus();
    const useImageKit =
      providerPref === "imagekit" ||
      (providerPref === "auto" && kind === "image" && hasImageKit);

    let uploaded;
    if (useImageKit && hasImageKit) {
      uploaded = await uploadToImageKit(buffer, file.type, safeName, folder);
    } else if (hasCloudinary) {
      uploaded = await uploadToCloudinaryRest(buffer, file.type, kind, folder);
    } else {
      return res.status(500).json({
        error: "Media provider env vars missing (ImageKit or Cloudinary)",
      });
    }

    return res.status(200).json({ ok: true, kind, ...uploaded });
  } catch (error) {
    return res.status(500).json({
      error: error?.message || "Upload failed",
    });
  }
}
