import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  NodeRequirement,
  PLACEMENT_STRATEGIES,
  PlacementStrategy,
  MAX_FLEET_NODES,
  MEMORY_TRIGGER_RANGE,
  MIN_FLEET_NODES,
  PROVISION_MODES,
  ProvisionMode,
  STANDING_ORDER_KINDS,
  StandingOrderKind,
} from '../scaling.core';

export class ScalingBoundsDto {
  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  min: number;

  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  desired: number;

  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  max: number;
}

export class ScalingLimitsDto {
  @IsOptional()
  @IsBoolean()
  hourlyBillingOnly?: boolean;

  /**
   * Absent means no ceiling at all, which is not the same as a ceiling of zero
   * — the block is replaced as a unit, so leaving it out is how a cap is
   * removed.
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  maxMonthlyCost?: number | null;
}

export class NodeRequirementDto implements NodeRequirement {
  @IsString()
  cpu: string;

  @IsString()
  memory: string;
}

export class StandingOrderDto {
  @IsIn(STANDING_ORDER_KINDS)
  kind: StandingOrderKind;

  @IsString()
  shape: string;

  @IsString()
  region: string;

  @IsInt()
  @Min(1)
  wanted: number;

  /** The node to drain and remove. Refused unless `kind` is `replace`. */
  @IsOptional()
  @IsString()
  replaces?: string | null;
}

export class WriteScalingGroupDto {
  @IsString()
  name: string;

  @ValidateNested()
  @Type(() => ScalingBoundsDto)
  bounds: ScalingBoundsDto;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  regions?: string[];

  /** In order of preference — the order is the preference. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  shapes?: string[];

  @IsOptional()
  @IsIn(PLACEMENT_STRATEGIES)
  strategy?: PlacementStrategy;

  /**
   * Bounded above because an hour of settling is no longer a check that the pod
   * is really stuck, it is an outage with a timer on it.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3600)
  settleSeconds?: number;

  /** Null turns it off. Below 50 a healthy fleet would never stop growing. */
  @IsOptional()
  @IsInt()
  @Min(MEMORY_TRIGGER_RANGE.min)
  @Max(MEMORY_TRIGGER_RANGE.max)
  memoryTriggerPercent?: number | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => ScalingLimitsDto)
  limits?: ScalingLimitsDto;

  @IsOptional()
  @IsIn(PROVISION_MODES)
  provision?: ProvisionMode;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StandingOrderDto)
  standingOrders?: StandingOrderDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => NodeRequirementDto)
  requirement?: NodeRequirementDto | null;
}

/**
 * Every field optional, and every field present replaced whole.
 *
 * The three bounds are three roles that only mean anything together — a patch
 * that could raise the ceiling without being shown the floor is a patch that
 * writes an inconsistent group.
 *
 * Present is the test, not truthy: `regions: []`, `shapes: []`,
 * `standingOrders: []` and `settleSeconds: 0` are values, and they land. A field
 * is left alone only by being left out — which is the only way a block can be
 * emptied at all, and a PATCH that took an empty array and quietly did nothing
 * would report success for a change it discarded.
 */
export class EditScalingGroupDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ScalingBoundsDto)
  bounds?: ScalingBoundsDto;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  regions?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  shapes?: string[];

  @IsOptional()
  @IsIn(PLACEMENT_STRATEGIES)
  strategy?: PlacementStrategy;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3600)
  settleSeconds?: number;

  /** Null turns it off. Below 50 a healthy fleet would never stop growing. */
  @IsOptional()
  @IsInt()
  @Min(MEMORY_TRIGGER_RANGE.min)
  @Max(MEMORY_TRIGGER_RANGE.max)
  memoryTriggerPercent?: number | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => ScalingLimitsDto)
  limits?: ScalingLimitsDto;

  @IsOptional()
  @IsIn(PROVISION_MODES)
  provision?: ProvisionMode;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StandingOrderDto)
  standingOrders?: StandingOrderDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => NodeRequirementDto)
  requirement?: NodeRequirementDto | null;
}

export class CostBoundsDto {
  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  min: number;

  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  max: number;
}

/**
 * A draft asked about before it is written: what these node limits would cost
 * on this cluster's provider. Every field left out is read from the cluster's
 * first group, or its defaults where it has none.
 */
export class ScalingCostRequestDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => CostBoundsDto)
  bounds?: CostBoundsDto;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  shapes?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  regions?: string[];

  @IsOptional()
  @IsNumber()
  @Min(0)
  maxMonthlyCost?: number | null;
}

export class ScalingFloorDto {
  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  min: number;
}

export class ApproveRemovalDto {
  /** The node the person saw, by name or ID. */
  @IsString()
  node: string;
}

export class ApprovePurchaseDto {
  @IsString()
  shape: string;

  @IsString()
  region: string;
}

/** Node limits a person is about to save, previewed before they are. */
export class RemovalPreviewRequestDto {
  @IsOptional()
  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  min?: number;

  @IsOptional()
  @IsInt()
  @Min(MIN_FLEET_NODES)
  @Max(MAX_FLEET_NODES)
  desired?: number;
}
