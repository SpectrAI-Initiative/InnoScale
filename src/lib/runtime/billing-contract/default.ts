import { createRuntimeBilling } from "@/lib/billing/adapters/runtime-billing";

/** Process composition root: binds the default MySQL-backed billing adapter. */
const runtime = createRuntimeBilling();
export const billingGate = runtime.billingGate;
export const usageMeter = runtime.usageMeter;
export const modelVendorKeys = runtime.modelVendorKeys;
