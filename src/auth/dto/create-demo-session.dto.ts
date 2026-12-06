import { IsString, Matches } from 'class-validator';

export class CreateDemoSessionDto {
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,64}$/)
  profileId!: string;
}
