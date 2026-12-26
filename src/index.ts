import 'dotenv/config';

const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_KEY = process.env.API_FOOTBALL_KEY;
const API_BASE = 'https://v3.football.api-sports.io';

// IDs das ligas monitoradas:
// Brasil: 71 (Série A), 72 (Série B), 73 (Copa do Brasil)
// Top 5 Europa: 39 (Premier League), 140 (La Liga), 135 (Serie A Itália), 78 (Bundesliga), 61 (Ligue 1)
// 2ª Divisão: 40 (EFL Championship), 141 (La Liga 2)
// Continentais & Mundiais: 2 (Champions League), 13 (Libertadores), 15 (Mundial de Clubes), 1 (Copa do Mundo)
// Arábia Saudita: 307 (Saudi Pro League)
const TARGET_LEAGUES = '71-72-73-39-140-135-78-61-40-141-2-13-15-1-307';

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

function hasDoubleCard(events: FixtureEvent[], maxGap = 2): boolean {
  const mins = events
    .filter((e) => e.type === 'Card')
    .map((e) => e.time.elapsed)
    .sort((a, b) => a - b);
  return mins.some((m, i) => i > 0 && m - mins[i - 1] <= maxGap);
}

async function main() {
  // Busca apenas jogos ao vivo das ligas alvo (1 única requisição)
  const liveFixtures = await apiGet<LiveFixture[]>(`/fixtures?live=${TARGET_LEAGUES}`);
  const active = liveFixtures.filter((f) => ['1H', '2H', 'HT'].includes(f.fixture.status.short));
  console.log(`Jogos ativos nas ligas monitoradas: ${active.length}`);

  // Limita a no máximo 8 jogos por execução para respeitar o limite de 10 req/min
  for (const match of active.slice(0, 8)) {
    const id = match.fixture.id;
    const status = match.fixture.status.short;
    const min = match.fixture.status.elapsed ?? (status === 'HT' ? 45 : 0);
    const homeGoals = match.goals.home ?? 0;
    const awayGoals = match.goals.away ?? 0;
    const goalsDiff = Math.abs(homeGoals - awayGoals);

    const events = await apiGet<FixtureEvent[]>(`/fixtures/events?fixture=${id}`);
    await sleep(6500); // pausa de 6,5s entre jogos para nunca bater o limite de 10/min

    const cards = events.filter((e) => e.type === 'Card');
    const yellows = cards.filter((e) => e.detail === 'Yellow Card').length;
    const reds = cards.filter((e) => e.detail === 'Red Card' || e.detail === 'Second Yellow card').length;
    const totalCards = yellows + reds;
    const doubleCard = hasDoubleCard(events, 2);

    const alerts: string[] = [];
    if (reds >= 1 && goalsDiff >= 2 && min <= 75) alerts.push('🟢 <b>TIER 1</b>: Vermelho + vantagem ≥ 2 gols');
    if (goalsDiff >= 3 && totalCards >= 3 && min <= 65) alerts.push('🟢 <b>TIER 1</b>: Goleada + 3+ cartões');
    if (totalCards >= 1 && min <= 10) alerts.push('🟡 <b>TIER 2</b>: 1+ cartão antes dos 10 min');
    if (totalCards >= 2 && min <= 20) alerts.push('🟡 <b>TIER 2</b>: 2+ cartões antes dos 20 min');
    if (totalCards === 3 && min <= 35) alerts.push('🟡 <b>TIER 2</b>: 3 cartões antes dos 35 min');
    if (status === 'HT' && totalCards === 3 && reds === 0) alerts.push('🟡 <b>TIER 2</b>: Intervalo com 3 cartões (sem vermelho)');
    if (min >= 60 && min <= 70 && totalCards >= 5) alerts.push('🟡 <b>TIER 2</b>: Linha esticada (5+ cartões entre 60–70 min)');
    if (totalCards >= 4 && min <= 45) alerts.push('🔴 <b>TIER 3</b>: 1º tempo quente (4+ cartões)');
    if (reds >= 1 && min <= 65) alerts.push('🔴 <b>TIER 3</b>: Vermelho antes dos 65 min');
    if (doubleCard && min <= 70) alerts.push('🔴 <b>TIER 3</b>: Cartão duplo (≤ 2 min)');

    if (alerts.length > 0) {
      await sendTelegram(
        `${alerts.join('\n')}\n\n` +
        `<b>Jogo:</b> ${match.teams.home.name} x ${match.teams.away.name}\n` +
        `<b>Liga:</b> ${match.league.name} (${match.league.country})\n` +
        `<b>Tempo:</b> ${status === 'HT' ? 'HT' : `${min}'`} | <b>Placar:</b> ${homeGoals} x ${awayGoals}\n` +
        `<b>Cartões:</b> ${yellows}🟨 ${reds}🟥`
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
