import 'dotenv/config';

const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_KEY = process.env.API_FOOTBALL_KEY;
const API_BASE = 'https://v3.football.api-sports.io';

if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID || !API_KEY) {
  console.error('Faltam secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID ou API_FOOTBALL_KEY');
  process.exit(1);
}

interface LiveFixture {
  fixture: { id: number; status: { short: string; elapsed: number | null } };
  league: { name: string; country: string };
  teams: { home: { name: string }; away: { name: string } };
  goals: { home: number | null; away: number | null };
}

interface FixtureEvent {
  time: { elapsed: number };
  type: string;
  detail: string;
}

interface FixtureStatTeam {
  statistics: { type: string; value: number | string | null }[];
}

async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'x-apisports-key': API_KEY! },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { response: T; errors: Record<string, string> };
  if (Object.keys(json.errors || {}).length > 0) {
    throw new Error(`API error: ${JSON.stringify(json.errors)}`);
  }
  return json.response;
}

async function sendTelegram(text: string) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) console.error('Telegram error:', await res.text());
}

function getStatSum(stats: FixtureStatTeam[], name: string): number {
  return stats.reduce((sum, team) => {
    const found = team.statistics.find((s) => s.type === name);
    return sum + (found && found.value !== null ? Number(found.value) || 0 : 0);
  }, 0);
}

function hasDoubleCard(events: FixtureEvent[], maxGap = 2): boolean {
  const mins = events
    .filter((e) => e.type === 'Card')
    .map((e) => e.time.elapsed)
    .sort((a, b) => a - b);
  return mins.some((m, i) => i > 0 && m - mins[i - 1] <= maxGap);
}

async function main() {
  const liveFixtures = await apiGet<LiveFixture[]>('/fixtures?live=all');
  const active = liveFixtures.filter((f) => ['1H', '2H', 'HT'].includes(f.fixture.status.short));
  console.log(`Jogos ativos: ${active.length}`);

  for (const match of active) {
    const id = match.fixture.id;
    const status = match.fixture.status.short;
    const min = match.fixture.status.elapsed ?? (status === 'HT' ? 45 : 0);
    const homeGoals = match.goals.home ?? 0;
    const awayGoals = match.goals.away ?? 0;
    const goalsDiff = Math.abs(homeGoals - awayGoals);

    const [events, stats] = await Promise.all([
      apiGet<FixtureEvent[]>(`/fixtures/events?fixture=${id}`),
      apiGet<FixtureStatTeam[]>(`/fixtures/statistics?fixture=${id}`),
    ]);

    const cards = events.filter((e) => e.type === 'Card');
    const yellows = cards.filter((e) => e.detail === 'Yellow Card').length;
    const reds = cards.filter((e) => e.detail === 'Red Card' || e.detail === 'Second Yellow card').length;
    const totalCards = yellows + reds;
    const fouls = stats.length ? getStatSum(stats, 'Fouls') : -1;
    const shots = stats.length ? getStatSum(stats, 'Shots on Goal') : -1;
    const doubleCard = hasDoubleCard(events, 2);

    const alerts: string[] = [];
    if (reds >= 1 && goalsDiff >= 2 && min <= 75) alerts.push('🟢 <b>TIER 1</b>: Vermelho + vantagem ≥ 2 gols');
    if (goalsDiff >= 3 && totalCards >= 3 && min <= 65) alerts.push('🟢 <b>TIER 1</b>: Goleada + 3+ cartões');
    if (totalCards >= 2 && fouls >= 0 && fouls <= 6 && min <= 35) alerts.push(`🟢 <b>TIER 1</b>: ${totalCards} cartões com apenas ${fouls} faltas`);
    if (totalCards >= 1 && min <= 10) alerts.push('🟡 <b>TIER 2</b>: 1+ cartão antes dos 10 min');
    if (totalCards >= 2 && min <= 20) alerts.push('🟡 <b>TIER 2</b>: 2+ cartões antes dos 20 min');
    if (totalCards === 3 && min <= 35) alerts.push('🟡 <b>TIER 2</b>: 3 cartões antes dos 35 min');
    if (status === 'HT' && totalCards === 3 && reds === 0) alerts.push('🟡 <b>TIER 2</b>: Intervalo com 3 cartões (sem vermelho)');
    if (min >= 60 && min <= 70 && totalCards >= 5) alerts.push('🟡 <b>TIER 2</b>: Linha esticada (5+ cartões entre 60–70 min)');
    if (min >= 55 && homeGoals === awayGoals && totalCards <= 2 && shots >= 0 && shots <= 3) alerts.push('🟡 <b>TIER 2</b>: Empate morno');
    if (totalCards >= 4 && min <= 45) alerts.push('🔴 <b>TIER 3</b>: 1º tempo quente (4+ cartões)');
    if (reds >= 1 && min <= 65) alerts.push('🔴 <b>TIER 3</b>: Vermelho antes dos 65 min');
    if (doubleCard && min <= 70) alerts.push('🔴 <b>TIER 3</b>: Cartão duplo (≤ 2 min)');

    if (alerts.length > 0) {
      await sendTelegram(
        `${alerts.join('\n')}\n\n` +
        `<b>Jogo:</b> ${match.teams.home.name} x ${match.teams.away.name}\n` +
        `<b>Liga:</b> ${match.league.name} (${match.league.country})\n` +
        `<b>Tempo:</b> ${status === 'HT' ? 'HT' : `${min}'`} | <b>Placar:</b> ${homeGoals} x ${awayGoals}\n` +
        `<b>Cartões:</b> ${yellows}🟨 ${reds}🟥${fouls >= 0 ? ` | <b>Faltas:</b> ${fouls}` : ''}`
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
