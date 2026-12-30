import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** The last addresses the name of a server resolved to. */
@Entity('server_names')
export class ServerNameEntity {
  @PrimaryColumn({
    type: 'varchar',
    length: 255,
    primaryKeyConstraintName: 'PK_server_names',
  })
  host: string;

  @Column({ type: 'jsonb' })
  addresses: string[];

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
