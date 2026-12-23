import { isCourtesyReply, isReactionText, thanksAddressee } from '../../src/utils/courtesyReply';

const STAFF = ['Jason Miller', 'Keaton Hall', 'José Ramirez', 'Leo'];

describe('isCourtesyReply', () => {
  it.each([
    'Thank you',
    'thanks!',
    'Thank you so much!!',
    'Thanks for everything.',
    'Thank you for your time',
    'ty',
    'Thx',
    'Ok',
    'okay thanks',
    'K.',
    'You too',
    'Same to you!',
    'Have a great day!',
    'Appreciate it',
    'Sounds good',
    'Gracias',
    'Muchas gracias!',
    'Thank you Jason',
    'Thanks, Keaton!',
    'thanks jose',
    'Ty Leo',
    'Thanks guys',
    'Thank you sir',
    "ty ma'am",
    'Thanks, team!',
    'Your welcome',
    'You’re welcome',
    '👍',
    '🙏🏽',
    'Thanks 😊',
    '❤️',
    'ok 👍',
    '😊😊',
    '👋',
    'Thanks! 🙏🏽',
    'Liked “Thanks for the opportunity to earn your business!”',
    'Loved "We appreciate you"',
    'Laughed at “Have a good one”',
    'Emphasized “Thank you for coming in”',
    'Reacted 👍 to “Thank you for coming in”',
    'Reacted ❤️ to “Thank you for coming in”',
    'Liked an image',
    'Liked “Your appointment is at 3:00 PM on Friday, Dec 4. Reply YES to confirm?”',
  ])('keeps %p on the closed lead', (body) => {
    expect(isCourtesyReply(body, STAFF)).toBe(true);
  });

  it.each([
    '',
    '   ',
    'Is the truck still available?',
    'Thanks, I bought somewhere else',
    'Thanks but I found one',
    'Thanks but no',
    `Thank you${'!'.repeat(60)}`,
    'Thanks! What about the blue one',
    'Can you call me',
    'Call me at 801-555-0100',
    'Thanks 5',
    'ok?',
    'thanks a',
    'Here is my email pat@example.com',
    'Thanks https://example.com',
    'Thanks www.example.com',
    'I want to come back in',
    'Actually I changed my mind, still interested',
    'Thank you so much for all your help with everything this week',
    'Not interested anymore',
    'Thanks, tomorrow',
    'Thank you, interested',
    'Thanks, unsubscribe',
    'Thank you, STOP',
    'Ty, please',
    'Thanks Maria',
    'Thank you so much Jason',
    'Хочу купить эту машину 🚗',
    'Thanks Спасибо',
    '谢谢',
    'No thanks',
    'No thank you',
    '👎',
    '😡',
    '❓',
    '📞',
    '‼️',
    'Thanks 🙄',
    'ok❓',
    'ok？',
    'Thanks １',
    'Reacted 👎 to “Hi Pat, it was great working with you”',
    'Reacted 😡 to “How did everything go?”',
    'Disliked “Thanks for coming in”',
    'Questioned “Your appointment is at 3:00 PM”',
  ])('sends %p to Needs review', (body) => {
    expect(isCourtesyReply(body, STAFF)).toBe(false);
  });

  it('only counts a name after thanks when it is someone on the team', () => {
    expect(isCourtesyReply('Thank you Jason')).toBe(false);
    expect(isCourtesyReply('Thank you Jason', ['Jason Miller'])).toBe(true);
    expect(isCourtesyReply('Thank you Jason', ['Jasonette Cole', null, undefined, ''])).toBe(false);
    expect(isCourtesyReply('Thanks guys')).toBe(true);
  });

  it('tells which name came after thanks so the team list is only read when needed', () => {
    expect(thanksAddressee('Thank you Jason')).toBe('JASON');
    expect(thanksAddressee('Thanks, tomorrow')).toBe('TOMORROW');
    expect(thanksAddressee('Thanks guys')).toBeNull();
    expect(thanksAddressee('Thank you')).toBeNull();
    expect(thanksAddressee('Thank you so much Jason')).toBeNull();
    expect(thanksAddressee('Is the truck still available?')).toBeNull();
    expect(thanksAddressee(undefined)).toBeNull();
  });

  it('treats missing text as not a courtesy reply', () => {
    expect(isCourtesyReply(undefined)).toBe(false);
    expect(isCourtesyReply(null)).toBe(false);
  });
});

describe('isReactionText', () => {
  it.each([
    'Liked “It is $24,900.”',
    'Loved "See you at 3"',
    'Emphasized “Your car is ready”',
    'Laughed at “Ha, sure”',
    'Disliked “The price went up”',
    'Questioned “We close at 6”',
    '  liked "ok"  ',
    'Reacted 👍 to “See you tomorrow”',
    'Reacted ❤️ to "Thanks for coming in"',
    'Reacted 👎🏽 to your message',
    'Reacted 😂 to your message',
  ])('treats %p as a reaction', (body) => {
    expect(isReactionText(body)).toBe(true);
  });

  it.each([
    'ok thanks',
    'Thanks!',
    'Liked it, can I come see it today?',
    'Loved "the blue one" but is it still for sale?',
    'I liked “the red one”, do you have it?',
    'Reacted to your message',
    'Reacted 👍 to the price, can you go lower?',
    '',
    undefined,
    null,
  ])('does not treat %p as a reaction', (body) => {
    expect(isReactionText(body)).toBe(false);
  });
});
