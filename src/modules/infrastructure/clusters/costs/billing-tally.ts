import {
  BillingBreakdownDto,
  NodeMonthToDateDto,
  RunRateNodeDto,
  VolumeMonthToDateDto,
} from '../dto/cluster-billing.dto';
import { Amount, ZERO } from './cost-accrual';

interface Split {
  compute: Amount;
  storage: Amount;
}

export interface Tally {
  spent: Split;
  forecast: Split;
  runRate: Split;
  nodes: Map<string, NodeMonthToDateDto>;
  volumes: Map<string, VolumeMonthToDateDto>;
  activeNodes: number;
  activeVolumes: number;
  unpriced: number;
  listPriced: number;
  unpricedActive: number;
  runRateNodes: RunRateNodeDto[];
}

export function newTally(): Tally {
  const split = (): Split => ({ compute: { ...ZERO }, storage: { ...ZERO } });
  return {
    spent: split(),
    forecast: split(),
    runRate: split(),
    nodes: new Map(),
    volumes: new Map(),
    activeNodes: 0,
    activeVolumes: 0,
    unpriced: 0,
    listPriced: 0,
    unpricedActive: 0,
    runRateNodes: [],
  };
}

export function grossOf(amount: Amount): number {
  return amount.gross ?? amount.net;
}

export function breakdownOf(
  compute: Amount,
  storage: Amount,
  traffic: Amount,
  decimals: number,
): BillingBreakdownDto {
  return {
    computeGross: grossOf(compute).toFixed(decimals),
    computeNet: compute.net.toFixed(decimals),
    storageGross: grossOf(storage).toFixed(decimals),
    storageNet: storage.net.toFixed(decimals),
    trafficGross: grossOf(traffic).toFixed(decimals),
    trafficNet: traffic.net.toFixed(decimals),
  };
}
