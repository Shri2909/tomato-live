/** Every sentence a caller reads is written here, from database facts. Model text never gets this far. */
import type { Status } from '../orders/schema.ts';
import type { DelayReason } from './delay.ts';

export const TOPICS = ['refund', 'cancel', 'cancel_reason', 'change', 'other'] as const;
export type Topic = (typeof TOPICS)[number];

/** The tool names, in one place: the brief fixes none. */
export const TOOLS = {
  status: 'get_order_status',
  timeline: 'get_order_timeline',
  delay: 'classify_delay',
  cannot: 'cannot_help',
} as const;
export type Choice =
  | { tool: typeof TOOLS.status | typeof TOOLS.timeline | typeof TOOLS.delay }
  | { tool: typeof TOOLS.cannot; topic: Topic };

export type Language = 'en' | 'hi' | 'hinglish';

export interface Step {
  step: 'placed' | 'paid' | 'accepted' | 'ready' | 'assigned' | 'picked_up' | 'delivered' | 'cancelled';
  /** Milliseconds. */
  at: number;
}

export interface Facts {
  id: string;
  status: Status;
  paid: boolean;
  hasRider: boolean;
  /** The assigned rider has sent no position for too long, or positions cannot be read. */
  riderSilent: boolean;
  /** Positions cannot be read at all: our fault, not the rider's. */
  positionUnknown: boolean;
  /** A position older than a few seconds, still used for the arrival time. */
  positionOld: boolean;
  /** A rider holds an offer for it right now. */
  offerPending: boolean;
  /** Null whenever an arrival time would mislead. */
  etaSeconds: number | null;
  delay: DelayReason | null;
  dispatchStopped: boolean;
  timeline: Step[];
}

const HINGLISH =
  /\b(mera|meri|mere|kahan|kaha|kidhar|hai|kab|kyu|kyun|kyon|nahi|nahin|karo|kardo|paisa|paise|wapas|aaya|aayega|kitna|abhi|bhai|chahiye|bolo|batao)\b/i;

/** By script and a word list, so it works with no model. */
export const languageOf = (question: string): Language =>
  /[ऀ-ॿ]/.test(question) ? 'hi' : HINGLISH.test(question) ? 'hinglish' : 'en';

const REFUND = /refund|money back|my money|(paise|paisa) (wapas|vapas)|रिफंड|(पैसे|पैसा) ?वापस/i;
const CANCEL = /\bcancel\b|cancel (kar|it)|कैंसल|कैंसिल|रद्द कर/i;
const CHANGE = /\b(change|modify|edit|add|remove)\b.*\b(order|address|item)|\bbadal|बदल/i;
const TIMELINE = /timeline|history|when did|what time did|what('s| has)? happened|so far/i;
/** "How long" asks for the arrival time, though "kitni der" holds the word for delay. */
const HOW_LONG = /how (long|much (more )?time)|kitn[ai] (der|time|samay)|कितनी देर|कितना (समय|टाइम)/i;
/** "Do not cancel" asks for the opposite of cancelling. */
const NOT_CANCEL = /\b(do not|don't|dont|never|not to) cancel\b|\bcancel (mat|na) \S+|रद्द मत|कैंसल मत/gi;
const WHY_CANCELLED =
  /\b(why|kyu|kyun|kyon)\b.*cancel|cancel.*\b(why|kyu|kyun|kyon)\b|क्यों.*(रद्द|कैंसल|कैंसिल)|(रद्द|कैंसल|कैंसिल).*क्यों/i;
const DELAY = /\b(why|late|delay|delayed|der|kyu|kyun|kyon)\b|देर|क्यों/i;
const ABOUT_AN_ORDER =
  /order|where|status|\beta\b|deliver|rider|food|arriv|track|time|when|kahan|kaha|kab|khana|ऑर्डर|आर्डर|कहाँ|कहां|कब|खाना|डिलीवरी|राइडर/i;

/** What to do when the model does not say. */
export function choiceByWords(question: string): Choice {
  const cannot = (topic: Topic): Choice => ({ tool: TOOLS.cannot, topic });
  if (REFUND.test(question)) return cannot('refund');
  const asked = question.replace(NOT_CANCEL, ' ');
  if (WHY_CANCELLED.test(asked)) return cannot('cancel_reason');
  if (CANCEL.test(asked)) return cannot('cancel');
  if (CHANGE.test(question)) return cannot('change');
  if (TIMELINE.test(question)) return { tool: TOOLS.timeline };
  if (HOW_LONG.test(question)) return { tool: TOOLS.status };
  if (DELAY.test(question)) return { tool: TOOLS.delay };
  return ABOUT_AN_ORDER.test(question) ? { tool: TOOLS.status } : cannot('other');
}

/**
 * The model picks one lookup, so it can pass over a refund or cancel request made along with another
 * question. The words add that refusal back.
 */
export function withRequest(choice: Choice, question: string): { choice: Choice; also: Topic | null } {
  const words = choiceByWords(question);
  if (words.tool !== TOOLS.cannot || words.topic === 'other' || words.topic === 'change') return { choice, also: null };
  if (choice.tool !== TOOLS.cannot) return { choice, also: words.topic };
  return { choice: choice.topic === 'other' ? words : choice, also: null };
}

/** Who is being told: a customer hears "your order", ops "the order". */
export interface Voice {
  lang: Language;
  admin: boolean;
}

type Line = Record<Language, string>;
const line = (en: string, hi: string, hinglish: string): Line => ({ en, hi, hinglish });

const statusLine = ({ lang, admin }: Voice, status: Status) =>
  ({
    en: `${admin ? 'The' : 'Your'} order is ${status}.`,
    hi: `${admin ? '' : 'आपका '}ऑर्डर ${status} है।`,
    hinglish: `${admin ? 'Order' : 'Aapka order'} ${status} hai.`,
  })[lang];

const CANNOT: Record<Exclude<Topic, 'other'>, Line> = {
  refund: line(
    'Support cannot give or promise a refund.',
    'सपोर्ट न रिफंड दे सकता है और न उसका वादा कर सकता है।',
    'Support refund nahi de sakta aur uska vaada bhi nahi kar sakta.',
  ),
  cancel: line('Support cannot cancel an order.', 'सपोर्ट ऑर्डर रद्द नहीं कर सकता।', 'Support order cancel nahi kar sakta.'),
  cancel_reason: line(
    'Support cannot tell you why an order was cancelled.',
    'सपोर्ट यह नहीं बता सकता कि ऑर्डर क्यों रद्द हुआ।',
    'Support yeh nahi bata sakta ki order kyu cancel hua.',
  ),
  change: line('Support cannot change an order.', 'सपोर्ट ऑर्डर बदल नहीं सकता।', 'Support order change nahi kar sakta.'),
};
const onlyOrders = ({ lang, admin }: Voice) =>
  ({
    en: `I can only help with ${admin ? 'the' : 'your'} order.`,
    hi: `मैं सिर्फ़ ${admin ? '' : 'आपके '}ऑर्डर के बारे में मदद कर सकता हूँ।`,
    hinglish: `Main sirf ${admin ? '' : 'aapke '}order mein madad kar sakta hoon.`,
  })[lang];
export const cannotLine = (voice: Voice, topic: Topic) => (topic === 'other' ? onlyOrders(voice) : CANNOT[topic][voice.lang]);

const PAID_AND_CANCELLED = line(
  'It was paid. Support cannot confirm any refund.',
  'इसका भुगतान हुआ था। सपोर्ट किसी रिफंड की पुष्टि नहीं कर सकता।',
  'Iska payment hua tha. Support kisi refund ko confirm nahi kar sakta.',
);
const NOT_PAID_AND_CANCELLED = line(
  'No payment is recorded for it.',
  'इसका कोई भुगतान दर्ज नहीं है।',
  'Iska koi payment record nahi hai.',
);
const NOT_PAID = line(
  'Payment has not been received yet.',
  'भुगतान अभी मिला नहीं है।',
  'Payment abhi mila nahi hai.',
);
const SEARCH_STOPPED = line(
  'We have stopped looking for a rider for it.',
  'इसके लिए राइडर की तलाश रोक दी गई है।',
  'Iske liye rider dhoondhna band ho gaya hai.',
);
const RIDER_SILENT = line(
  "The rider's location is not updating, so there is no arrival time.",
  'राइडर की लोकेशन अपडेट नहीं हो रही, इसलिए पहुँचने का समय नहीं बताया जा सकता।',
  'Rider ki location update nahi ho rahi, isliye pahunchne ka time nahi bata sakte.',
);

const POSITION_UNKNOWN = line(
  "I cannot read the rider's location right now, so there is no arrival time.",
  'अभी राइडर की लोकेशन पढ़ी नहीं जा पा रही, इसलिए पहुँचने का समय नहीं बताया जा सकता।',
  'Abhi rider ki location padh nahi paa rahe, isliye pahunchne ka time nahi bata sakte.',
);
const POSITION_OLD = line(
  "The rider's location is a little old, so the time may be off.",
  'राइडर की लोकेशन थोड़ी पुरानी है, इसलिए समय आगे-पीछे हो सकता है।',
  'Rider ki location thodi purani hai, isliye time aage-peeche ho sakta hai.',
);
const OFFER_PENDING = line(
  'A rider has been offered this order and has not accepted yet.',
  'एक राइडर को यह ऑर्डर दिया गया है, उसने अभी स्वीकार नहीं किया है।',
  'Ek rider ko yeh order offer hua hai, usne abhi accept nahi kiya hai.',
);

const DELAYS: Record<DelayReason, Line | null> = {
  PAYMENT_PENDING: line(
    'It is held up because the payment is still pending.',
    'भुगतान बाकी होने के कारण यह रुका हुआ है।',
    'Payment pending hone ki wajah se yeh ruka hua hai.',
  ),
  RESTAURANT_SLOW: line(
    'The restaurant is taking longer than usual.',
    'रेस्टोरेंट को सामान्य से ज़्यादा समय लग रहा है।',
    'Restaurant ko usual se zyada time lag raha hai.',
  ),
  OFFERS_TIMED_OUT: line(
    'A rider offered this order did not accept it in time.',
    'जिस राइडर को यह ऑर्डर दिया गया, उसने समय पर स्वीकार नहीं किया।',
    'Jis rider ko yeh order offer hua, usne time par accept nahi kiya.',
  ),
  NO_RIDER_AVAILABLE: line(
    'No rider has been available yet.',
    'अभी तक कोई राइडर उपलब्ध नहीं हुआ है।',
    'Abhi tak koi rider available nahi hua.',
  ),
  RIDER_EN_ROUTE_DELAY: line(
    'The rider is taking longer than expected.',
    'राइडर को उम्मीद से ज़्यादा समय लग रहा है।',
    'Rider ko expected se zyada time lag raha hai.',
  ),
  ON_TIME: null,
};
const NO_DELAY = line('No delay is detected right now.', 'अभी कोई देरी नहीं दिख रही।', 'Abhi koi delay nahi dikh raha.');
const WAITING_FOR_PAYMENT = line('It is waiting for payment.', 'यह भुगतान का इंतज़ार कर रहा है।', 'Yeh payment ka wait kar raha hai.');
// A finished order may have been late: say nothing either way.
const CLOSED = line(
  'It is closed, so I cannot tell you about past delays.',
  'यह ऑर्डर बंद हो चुका है, इसलिए पिछली देरी के बारे में नहीं बता सकते।',
  'Yeh order band ho chuka hai, isliye purane delay ke baare mein nahi bata sakte.',
);

function eta(facts: Facts, { lang }: Voice): string | null {
  if (facts.etaSeconds === null) return null;
  const minutes = Math.max(1, Math.ceil(facts.etaSeconds / 60));
  if (facts.hasRider) {
    return {
      en: `Estimated arrival in about ${minutes} min.`,
      hi: `लगभग ${minutes} मिनट में पहुँचने का अनुमान है।`,
      hinglish: `Lagbhag ${minutes} minute mein pahunchne ka andaaza hai.`,
    }[lang];
  }
  return {
    en: `Rough estimate: about ${minutes} min; no rider is assigned yet.`,
    hi: `मोटा अनुमान: लगभग ${minutes} मिनट; अभी कोई राइडर तय नहीं हुआ है।`,
    hinglish: `Mota andaaza: lagbhag ${minutes} minute; abhi koi rider assign nahi hua.`,
  }[lang];
}

const STEPS: Record<Step['step'], Line> = {
  placed: line('placed', 'ऑर्डर दिया', 'order diya'),
  paid: line('paid', 'भुगतान', 'payment'),
  accepted: line('accepted', 'रेस्टोरेंट ने स्वीकारा', 'restaurant ne accept kiya'),
  ready: line('ready', 'खाना तैयार', 'khana ready'),
  assigned: line('rider assigned', 'राइडर तय', 'rider assign'),
  picked_up: line('picked up', 'राइडर ने उठाया', 'rider ne pick kiya'),
  delivered: line('delivered', 'पहुँचाया', 'deliver hua'),
  cancelled: line('cancelled', 'रद्द', 'cancel hua'),
};
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const timeline = (facts: Facts, { lang }: Voice) =>
  `${{ en: 'Timeline', hi: 'समयरेखा', hinglish: 'Timeline' }[lang]} (IST): ${facts.timeline
    .map(({ step, at }) => `${STEPS[step][lang]} ${clock.format(at)}`)
    .join('; ')}.`;

/** A rider holding an offer makes "no rider" the wrong thing to say. */
function delayLine(facts: Facts, lang: Language): string | undefined {
  const searching = facts.delay === 'NO_RIDER_AVAILABLE' || facts.delay === 'OFFERS_TIMED_OUT';
  if (searching && facts.offerPending) return OFFER_PENDING[lang];
  return facts.delay ? DELAYS[facts.delay]?.[lang] : undefined;
}

/** The answer about one order. */
export function renderOrder(facts: Facts, choice: Choice, voice: Voice): string {
  const { lang } = voice;
  const open = facts.status !== 'DELIVERED' && facts.status !== 'CANCELLED';
  const blind = facts.riderSilent || facts.positionUnknown;
  const lines = [
    choice.tool === TOOLS.cannot ? cannotLine(voice, choice.topic) : null,
    statusLine(voice, facts.status),
    facts.status === 'CANCELLED' ? (facts.paid ? PAID_AND_CANCELLED : NOT_PAID_AND_CANCELLED)[lang] : null,
    open && !facts.paid ? NOT_PAID[lang] : null,
    delayLine(facts, lang),
    open && facts.dispatchStopped && !facts.hasRider ? SEARCH_STOPPED[lang] : null,
    open && facts.riderSilent ? RIDER_SILENT[lang] : null,
    open && facts.positionUnknown ? POSITION_UNKNOWN[lang] : null,
    eta(facts, voice),
    open && facts.positionOld && facts.etaSeconds !== null ? POSITION_OLD[lang] : null,
    choice.tool === TOOLS.delay && facts.delay === 'ON_TIME' && !blind
      ? (facts.paid ? NO_DELAY : WAITING_FOR_PAYMENT)[lang]
      : null,
    choice.tool === TOOLS.delay && !open ? CLOSED[lang] : null,
    choice.tool === TOOLS.timeline ? timeline(facts, voice) : null,
  ];
  return lines.filter(Boolean).join(' ');
}

/** Several orders are open: answer the question for each, and ask which one is meant. */
export function renderChoose(orders: Facts[], more: boolean, choice: Choice, voice: Voice): string {
  const { lang } = voice;
  // What support cannot do is said once; each order then gets its plain status.
  const each: Choice = choice.tool === TOOLS.cannot ? { tool: TOOLS.status } : choice;
  const list = orders.map((o) => `${o.id}: ${renderOrder(o, each, voice)}`).join(' | ');
  const count = more
    ? { en: `more than ${orders.length}`, hi: `${orders.length} से ज़्यादा`, hinglish: `${orders.length} se zyada` }[lang]
    : String(orders.length);
  return [
    choice.tool === TOOLS.cannot ? cannotLine(voice, choice.topic) : null,
    {
      en: `You have ${count} open orders. ${list} Send the order_id of the one you mean.`,
      hi: `आपके ${count} ऑर्डर चल रहे हैं। ${list} जिस ऑर्डर के बारे में पूछना है, उसका order_id भेजें।`,
      hinglish: `Aapke ${count} order chal rahe hain. ${list} Jiske baare mein poochna hai uska order_id bhejiye.`,
    }[lang],
  ]
    .filter(Boolean)
    .join(' ');
}

/** No order to talk about: the customer has none, or ops named none. */
export function renderNoOrder(choice: Choice, voice: Voice): string {
  const none = voice.admin
    ? line('Send the order_id of the order.', 'ऑर्डर का order_id भेजें।', 'Order ka order_id bhejiye.')
    : line('You have no orders yet.', 'आपका अभी कोई ऑर्डर नहीं है।', 'Aapka abhi koi order nahi hai.');
  return [choice.tool === TOOLS.cannot ? cannotLine(voice, choice.topic) : null, none[voice.lang]]
    .filter(Boolean)
    .join(' ');
}
