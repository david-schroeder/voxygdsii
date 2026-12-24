import type { Metadata } from "next";

import "./globals.css";

export const metadata: Metadata = {
  title: "voxy_gds",
  description: "3D GDSII viewer for very large designs",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
