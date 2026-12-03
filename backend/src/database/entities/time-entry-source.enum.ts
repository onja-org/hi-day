export enum TimeEntrySource {
  WEB = 'web',
  /** The desktop app — a Device on Windows, macOS or Linux. */
  AGENT = 'agent',
  /** The phone app — a Device on iOS or Android. */
  MOBILE = 'mobile',
  /** Entered directly with an explicit start/end, not from a live timer. */
  MANUAL = 'manual',
}
