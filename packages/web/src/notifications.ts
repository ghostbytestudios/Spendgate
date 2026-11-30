/** Ask only from a click. The dashboard explains why before this runs. */
export async function enableApprovalNotifications(): Promise<NotificationPermission> {
  if (!('Notification' in window)) return 'denied';
  return Notification.requestPermission();
}
