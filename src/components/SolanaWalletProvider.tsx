'use client';

import React, { createContext, useContext, useMemo, useState } from 'react';
import {
  ConnectionProvider,
  WalletProvider,
} from '@solana/wallet-adapter-react';
import { WalletModalProvider } from '@solana/wallet-adapter-react-ui';
import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { SolflareWalletAdapter } from '@solana/wallet-adapter-solflare';
import {
  DEFAULT_SOLANA_DEVNET_RPC,
  DEFAULT_SOLANA_MAINNET_RPC,
} from '@/lib/corridors/registry';
import '@solana/wallet-adapter-react-ui/styles.css';

export type SolanaClusterChoice = 'mainnet-beta' | 'devnet';

interface ClusterContextValue {
  cluster: SolanaClusterChoice;
  setCluster: (c: SolanaClusterChoice) => void;
}

const ClusterContext = createContext<ClusterContextValue>({
  cluster: 'devnet',
  setCluster: () => {},
});

export function useSolanaCluster() {
  return useContext(ClusterContext);
}

export function SolanaWalletProvider({ children }: { children: React.ReactNode }) {
  const [cluster, setCluster] = useState<SolanaClusterChoice>('devnet');

  const endpoint = useMemo(
    () =>
      cluster === 'devnet'
        ? DEFAULT_SOLANA_DEVNET_RPC
        : DEFAULT_SOLANA_MAINNET_RPC,
    [cluster]
  );

  const wallets = useMemo(
    () => [new PhantomWalletAdapter(), new SolflareWalletAdapter()],
    []
  );

  return (
    <ClusterContext.Provider value={{ cluster, setCluster }}>
      <ConnectionProvider endpoint={endpoint}>
        <WalletProvider wallets={wallets} autoConnect={false}>
          <WalletModalProvider>{children}</WalletModalProvider>
        </WalletProvider>
      </ConnectionProvider>
    </ClusterContext.Provider>
  );
}
