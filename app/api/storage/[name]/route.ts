import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  isStorageFileName,
  readStorageFile,
  writeStorageFile,
} from "@/lib/parquet-storage";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ name: string }> },
) {
  const { name } = await context.params;

  if (!isStorageFileName(name)) {
    return NextResponse.json(
      { error: "File non consentito." },
      { status: 404 },
    );
  }

  const file = await readStorageFile(name);
  if (!file) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const base64Data = Buffer.from(file).toString("base64");

  return NextResponse.json({
    base64: base64Data,
  });
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ name: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { name } = await context.params;
  if (!isStorageFileName(name)) {
    return NextResponse.json(
      { error: "File non consentito." },
      { status: 404 },
    );
  }

  const body = await request.json();
  if (!body.base64) {
    return NextResponse.json(
      { error: "Payload vuoto o non in Base64." },
      { status: 400 },
    );
  }

  const contentBuffer = Buffer.from(body.base64, "base64");

  await writeStorageFile(name, contentBuffer);
  return NextResponse.json({ success: true }, { status: 200 });
}
