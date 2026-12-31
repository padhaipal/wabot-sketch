import {
  IsString,
  IsBoolean,
  IsOptional,
  IsArray,
  IsIn,
  ValidateNested,
  IsDefined,
  ValidateIf,
  ArrayMinSize,
  ArrayMaxSize,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { OtelCarrierDto } from '../../../otel/otel.dto.js';

// One answer option injected into a WhatsApp Flow at send time. Meta caps
// RadioButtonsGroup option titles at 30 chars and descriptions at 300
// (enforced again in outbound.service.ts at send).
export class OutboundFlowOptionDto {
  @IsString()
  @MaxLength(100)
  id!: string;

  @IsString()
  @MaxLength(30)
  title!: string;

  @IsString()
  @MaxLength(300)
  description!: string;
}

export class OutboundFlowDataPayloadDto {
  // Rendered as TextBody in the flow (Meta cap 4096).
  @IsString()
  @MaxLength(4096)
  question_text!: string;

  // Level 11+ passage-in-flow variant (2026-09): the reading passage shown
  // above the question, its own TextBody (Meta cap 4096). Absent for the
  // read-first flow.
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  passage_text?: string;

  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => OutboundFlowOptionDto)
  options!: OutboundFlowOptionDto[];
}

// Payload for a `flow` media item — becomes an interactive/flow Cloud API
// message referencing the once-published flow asset (no data endpoint; all
// dynamic content travels in `data` via the navigate action). Mirror of
// pp-sketch's OutboundFlowData.
export class OutboundFlowDto {
  @IsString()
  flow_id!: string;

  // Flow message body text (Meta cap 1024 for interactive bodies).
  @IsString()
  @MaxLength(1024)
  body!: string;

  // CTA button label ("advised to be 30 characters or less" per Meta).
  @IsString()
  @MaxLength(30)
  cta!: string;

  @IsString()
  @MaxLength(100)
  screen!: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => OutboundFlowDataPayloadDto)
  data!: OutboundFlowDataPayloadDto;
}

// One tappable row of an interactive list. Meta caps: title 24 chars,
// description 72, id 200.
export class OutboundListRowDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(24)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(72)
  description?: string;
}

// Payload for a `list` media item — becomes an interactive/list Cloud API
// message (single section). Meta allows 10 rows in total. Mirror of
// pp-sketch's OutboundListData.
export class OutboundListDto {
  @IsString()
  @MinLength(1)
  @MaxLength(4096)
  body!: string;

  // Label of the button that opens the list.
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  button!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => OutboundListRowDto)
  rows!: OutboundListRowDto[];
}

export class OutboundMediaItemDto {
  @IsIn(['audio', 'video', 'image', 'sticker', 'text', 'flow', 'list'])
  type!: 'audio' | 'video' | 'image' | 'sticker' | 'text' | 'flow' | 'list';

  @ValidateIf(
    (o: OutboundMediaItemDto) =>
      o.type !== 'text' && o.type !== 'flow' && o.type !== 'list',
  )
  @IsString()
  url?: string;

  @ValidateIf((o: OutboundMediaItemDto) => o.type === 'text')
  @IsString()
  body?: string;

  @ValidateIf((o: OutboundMediaItemDto) => o.type === 'flow')
  @IsDefined()
  @ValidateNested()
  @Type(() => OutboundFlowDto)
  flow?: OutboundFlowDto;

  @ValidateIf((o: OutboundMediaItemDto) => o.type === 'list')
  @IsDefined()
  @ValidateNested()
  @Type(() => OutboundListDto)
  list?: OutboundListDto;

  // Optional MIME type hint (informational). Stickers are sent with type='sticker' explicitly.
  @IsOptional()
  @IsString()
  mime_type?: string;

  // pp-sketch media_metadata row this item was sent from, and the lesson
  // step that chose it. Observability only: logged and kept against the
  // reply wamid so a later 'failed' status can name the media WhatsApp
  // refused (and wabot can report it back to pp-sketch).
  @IsOptional()
  @IsString()
  media_metadata_id?: string;

  @IsOptional()
  @IsString()
  state_transition_id?: string;
}

export class SendMessageDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => OtelCarrierDto)
  otel!: OtelCarrierDto;

  @IsString()
  user_external_id!: string;

  @IsString()
  wamid!: string;

  @IsOptional()
  @IsBoolean()
  consecutive?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => OutboundMediaItemDto)
  media!: OutboundMediaItemDto[];
}

export class SendNotificationDto {
  @IsString()
  user_external_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => OutboundMediaItemDto)
  media!: OutboundMediaItemDto[];
}

export class DownloadMediaDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => OtelCarrierDto)
  otel!: OtelCarrierDto;

  @IsString()
  media_url!: string;

  // Owner of the media when user-scoped (load-test users short-circuit the
  // real WhatsApp fetch); absent for user-less callers.
  @IsOptional()
  @IsString()
  user_external_id?: string;
}

export class UploadMediaResponseDto {
  wa_media_url!: string;
}
