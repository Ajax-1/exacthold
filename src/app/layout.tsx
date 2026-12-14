import type { Metadata } from 'next';
import { SolanaWalletProvider } from '@/components/SolanaWalletProvider';
import './globals.css';

export const metadata: Metadata = {
  title: 'ExactHold — Local-Currency Protected Payments on Solana',
  description:
    'Agree in Reais, Pesos, Rand, or Rupiah. Lock safely on Solana. When delivered, the seller gets their exact local cash-out amount—and every unused cent of FX cushion returns to the buyer.',
  icons: {
    icon: '/icon.svg',
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-[100dvh] bg-canvas text-ink antialiased selection:bg-brand-100 selection:text-brand-900">
        <SolanaWalletProvider>{children}</SolanaWalletProvider>
      </body>
    </html>
  );
}
