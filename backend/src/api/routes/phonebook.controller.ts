/** Contacts page: the phonebook read from the Digium global.xml (services/phonebook.ts). */

import { Controller } from '@nestjs/common';
import { readPhonebook } from '../../services/phonebook';
import { Auth, Get } from '../routing';

@Controller()
export class PhonebookController {
  /** Every signed-in user may read the phonebook. {available, file, updated_at, contacts, error?} */
  @Get('/api/phonebook')
  @Auth('user')
  async getPhonebook() {
    return readPhonebook();
  }
}
