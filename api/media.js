import crypto from "crypto";
import { v2 as cloudinary } from "cloudinary";

export const runtime = "nodejs";

const hasCloudinary =
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET;

const hasImageKit =
  process.env.IMAGEKIT_PRIVATE_KEY &&
  process.env.IMAGEKIT_PUBLIC_KEY &&
  process.env.IMAGEKIT_URL_ENDPOINT;

if (hasCloudinary) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

const LIMITS = {
  image: 6 * 1024 * 1024,  // 6 MB
  video: 45 * 1024 * 1024, // 45 MB
};

function detectKind(file, requestedType) {
  const mime = String(file?.type || "").toLowerCase();
  if (requestedType === "video" || mime.startsWith("video/")) return "video";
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

async function uploadToCloudinary(buffer, mime, kind, folder) {
  const dataUri = `data:${mime || (kind === "video" ? "video/mp4" : "image/jpeg")};base64,${buffer.toString("base64")}`;

  const options = {
    folder,
    resource_type: kind,
    overwrite: false,
    ...(kind === "image"
      ? {
          transformation: [
            { width: 1080, height: 1080, crop: "limit", quality: "auto:eco", fetch_format: "auto" },
          ],
        }
      : {
          eager: [{ width: 720, crop: "limit", quality: "auto:eco", format: "mp4" }],
          eager_async: true,
        }),
  };

  const res = await cloudinary.uploader.upload(dataUri, options);
  return {
    provider: "cloudinary",
    url: res.secure_url,
    public_id: res.public_id,
    bytes: res.bytes,
  };
}

async function uploadToImageKit(buffer, fileName, folder) {
  const auth = Buffer.from(`${process.env.IMAGEKIT_PRIVATE_KEY}:`).toString("base64");
  const body = new FormData();
  body.append("file", new Blob([buffer]), fileName || `upload_${Date.now()}`);
  body.append("fileName", fileName || `upload_${Date.now()}`);
  body.append("folder", `/${folder}`);
  body.append("useUniqueFileName", "true");

  const res = await fetch("https://upload.imagekit.io/api/v1/files/upload", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}` },
    body,
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data?.message || "ImageKit upload failed");

  return {
    provider: "imagekit",
    url: data.url,
    file_id: data.fileId,
    bytes: data.size,
  };
}

export async function POST(req) {
  try {
    const formData = await req.formData();
    const file = formData.get("file");

    if (!file || typeof file.arrayBuffer !== "function") {
      return Response.json({ error: "No file found" }, { status: 400 });
    }

    const requestedType = String(formData.get("type") || "").toLowerCase();
    const purpose = String(formData.get("purpose") || "").toLowerCase(); // avatar | cover | mini
    const providerPref = String(formData.get("provider") || "auto").toLowerCase(); // auto | imagekit | cloudinary

    const kind = detectKind(file, requestedType);
    if (file.size > LIMITS[kind]) {
      return Response.json({ error: `File too large for ${kind}` }, { status: 413 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const folder = getFolder(kind, purpose);
    const safeName = `${crypto.randomUUID()}_${String(file.name || kind).replace(/[^a-zA-Z0-9._-]/g, "_")}`;

    // ছবি হলে ImageKit আগে (না থাকলে Cloudinary); ভিডিও হলে Cloudinary
    const useImageKit =
      providerPref === "imagekit" ||
      (providerPref === "auto" && kind === "image" && hasImageKit);

    let uploaded;
    if (useImageKit && hasImageKit) {
      uploaded = await uploadToImageKit(buffer, safeName, folder);
    } else if (hasCloudinary) {
      uploaded = await uploadToCloudinary(buffer, file.type, kind, folder);
    } else {
      return Response.json({ error: "Media provider not configured" }, { status: 500 });
    }

    return Response.json({ ok: true, kind, ...uploaded });
  } catch (error) {
    return Response.json({ error: error?.message || "Upload failed" }, { status: 500 });
  }
}
