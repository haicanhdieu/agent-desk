// The view shapes of the sign-in page: what it draws from the public methods answer.

/** One button of the sign-in page. */
export interface SignInOffer {
  id: string;
  name: string;
  pluginId: string;
  logo: string;
}

/** The public methods answer: what the sign-in page draws. */
export interface SignInOffers {
  setupRequired: boolean;
  methods: SignInOffer[];
}
