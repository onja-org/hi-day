import type { Metadata } from "next";
import { NotificationDetailContent } from "@/components/NotificationDetailContent";

export const metadata: Metadata = { title: "Notification" };

type NotificationPageProps = {
  params: Promise<{ notificationId: string }>;
};

export default async function NotificationPage({ params }: NotificationPageProps) {
  const { notificationId } = await params;
  return <NotificationDetailContent notificationId={notificationId} />;
}
