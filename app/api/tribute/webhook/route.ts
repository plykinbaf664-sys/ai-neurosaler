import { handleTributePaymentUpdate } from "@/lib/neiroclozer/threads-agent-stars";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    return await handleTributePaymentUpdate(request);
  } catch {
    console.error("Threads Agent Tribute webhook requires retry");
    return Response.json({ status: "retry" }, { status: 503 });
  }
}
