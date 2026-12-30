import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class AddressKeyDto {
  @ApiProperty({ description: 'The component that answers there.' })
  @Sensitivity(Sensitivity.PUBLIC)
  component: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER, { screenOnly: true })
  url: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The value of the Cookie header to send with every request to this address, as `name=value`. It opens this address only, with what whoever asked for it may do there. Null when they may not open it, or when no cookie is needed: `reason` says which.',
  })
  // What the call is for, for an agent too: only a shared screen hides it.
  @Sensitivity(Sensitivity.CREDENTIAL, { conditional: true, screenOnly: true })
  cookie: string | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'When it stops: eight hours from now, or the end of the instance if that comes first. It stops earlier if the role, the account or the API key it was asked with does.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  until: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why there is no key for this address: whoever asked may not open it, or it is open to anybody and needs none.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  reason: string | null;
}

export class AddressKeysDto {
  @ApiProperty({
    type: [AddressKeyDto],
    description:
      'One for each address published now. Empty while none is, or when the instance has none.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  keys: AddressKeyDto[];
}
