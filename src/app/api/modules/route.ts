import { NextResponse } from "next/server";
import { moduleInfosLive } from "@/lib/engine/registry";

export const dynamic = "force-dynamic";

export async function GET() {
  const modules = await moduleInfosLive();
  return NextResponse.json({ modules });
}
