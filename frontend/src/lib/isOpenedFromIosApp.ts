import { cookies } from "next/headers";
import { IOS_APP_COOKIE } from "./iosAppSession";

/** Server-side only. Client Components get this through `useBillingEnabled`. */
export async function isOpenedFromIosApp(): Promise<boolean> {
  return (await cookies()).has(IOS_APP_COOKIE);
}
