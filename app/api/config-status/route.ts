import { NextResponse } from "next/server";
import { inspectConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json(inspectConfig(), {
    headers: { "Cache-Control": "no-store" },
  });
}
