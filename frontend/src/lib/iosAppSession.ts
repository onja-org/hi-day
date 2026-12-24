/**
 * How the web app knows it was opened from the iPhone app. Every link the
 * app opens carries `?source=ios-app` (ios/Hiday/Support/WebAppLink.swift);
 * the proxy swaps that for a cookie, so it outlives redirects, a login and
 * moving between pages. Apple doesn't let an app lead people to a payment
 * outside In-App Purchase, so these sessions show no billing at all.
 */
export const APP_SOURCE_PARAM = "source";
export const IOS_APP_SOURCE = "ios-app";
export const IOS_APP_COOKIE = "opened_from_ios_app";
