import { isKnockoutRoundName, type BracketOverview, type FullMatchData, type RoundWithMatches } from '@/services/bracketService';

export interface GeneratedBracketImage {
  blob: Blob;
  dataUrl: string;
  filename: string;
  width: number;
  height: number;
}

const CARD_W = 246;
const CARD_H = 104;
const FINAL_CARD_W = 278;
const FINAL_CARD_H = 114;
const CHAMPION_BOX_W = 278;
const CHAMPION_BOX_H = 132;
const ROUND_HEADER_H = 34;
const COL_GAP = 54;
const ROW_GAP = 18;
const HEADER_H = 116;
const FOOTER_H = 44;
const PAD_X = 48;
const PAD_Y = 24;

function getPlaceholderLabel(match: FullMatchData, isSlotA: boolean, roundName?: string): string {
  if (match.notes && match.notes.includes('BYE')) return 'BYE (Auto-Advance)';
  const rName = (roundName || '').toLowerCase();
  if (rName.includes('grand final') || rName === 'final') {
    return isSlotA ? 'Winner of SF1' : 'Winner of SF2';
  }
  if (rName.includes('semi')) {
    if (match.match_position === 1) return isSlotA ? 'Winner of QF1' : 'Winner of QF2';
    if (match.match_position === 2) return isSlotA ? 'Winner of QF3' : 'Winner of QF4';
  }
  const parentNum = isSlotA ? match.match_position * 2 - 1 : match.match_position * 2;
  return `Winner of M#${parentNum}`;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let truncated = text;
  while (truncated.length > 1 && ctx.measureText(`${truncated}...`).width > maxWidth) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}...`;
}

function formatFormatLabel(format: string): string {
  switch (format) {
    case 'group_knockout':
      return 'GROUP + KNOCKOUT';
    case 'knockout':
      return 'KNOCKOUT PLAYOFF';
    case 'league':
      return 'LEAGUE PLAYOFF';
    default:
      return format.replace(/_/g, ' ').toUpperCase();
  }
}

function drawMatchBox(
  ctx: CanvasRenderingContext2D,
  match: FullMatchData,
  roundName: string | undefined,
  x: number,
  y: number,
  w: number,
  h: number,
  isFinalMatch: boolean
) {
  const isCompleted = match.status === 'completed' || match.status === 'walkover';
  const isLive = match.status === 'live';
  const isBye = match.status === 'walkover' || Boolean(match.notes?.includes('BYE'));

  // Card background
  drawRoundedRect(ctx, x, y, w, h, 14);
  ctx.fillStyle = isFinalMatch ? '#FFFBEB' : '#FFFFFF';
  ctx.fill();

  ctx.lineWidth = isFinalMatch || isLive ? 2.5 : 1.5;
  ctx.strokeStyle = isFinalMatch
    ? '#F59E0B'
    : isLive
    ? '#FF168B'
    : isCompleted
    ? '#3434FF'
    : '#CBD5E1';
  ctx.stroke();

  // Header strip
  ctx.save();
  drawRoundedRect(ctx, x, y, w, h, 14);
  ctx.clip();

  ctx.fillStyle = isFinalMatch ? '#F59E0B' : isLive ? '#E11D48' : '#1212B8';
  ctx.fillRect(x, y, w, 24);

  ctx.font = '800 10px Inter, system-ui, -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = isFinalMatch ? '#0F172A' : '#FFFFFF';
  ctx.fillText(
    isFinalMatch ? `★ GRAND FINAL • M#${match.match_position}` : `MATCH #${match.match_position}`,
    x + 10,
    y + 12
  );

  // Status badge on header right
  const statusText = isLive
    ? 'LIVE'
    : isBye
    ? 'BYE'
    : isCompleted
    ? 'FINAL'
    : (match.status || 'TBD').toUpperCase();
  ctx.font = '800 9px Inter, system-ui, -apple-system, sans-serif';
  const badgeW = Math.max(36, ctx.measureText(statusText).width + 12);
  drawRoundedRect(ctx, x + w - badgeW - 8, y + 5, badgeW, 14, 7);
  ctx.fillStyle = isFinalMatch
    ? '#0F172A'
    : isLive
    ? '#FFFFFF'
    : isCompleted
    ? '#FFFF00'
    : 'rgba(255,255,255,0.2)';
  ctx.fill();
  ctx.fillStyle = isFinalMatch
    ? '#FDE047'
    : isLive
    ? '#BE123C'
    : isCompleted
    ? '#08088F'
    : '#FFFFFF';
  ctx.textAlign = 'center';
  ctx.fillText(statusText, x + w - badgeW / 2 - 8, y + 12);
  ctx.textAlign = 'left';

  // Two player rows
  const slotConfigs = [
    {
      participant: match.participantAUser,
      score: match.score_a,
      penaltyScore: match.penalty_score_a,
      isWinner: isCompleted && match.winner_id === match.participant_a && Boolean(match.participant_a),
      isLoser: isCompleted && match.winner_id !== match.participant_a && Boolean(match.participant_a),
      isSlotA: true,
      rowY: y + 30,
    },
    {
      participant: match.participantBUser,
      score: match.score_b,
      penaltyScore: match.penalty_score_b,
      isWinner: isCompleted && match.winner_id === match.participant_b && Boolean(match.participant_b),
      isLoser: isCompleted && match.winner_id !== match.participant_b && Boolean(match.participant_b),
      isSlotA: false,
      rowY: y + (isFinalMatch ? 68 : 64),
    },
  ];

  const rowH = isFinalMatch ? 33 : 30;

  for (const slot of slotConfigs) {
    drawRoundedRect(ctx, x + 8, slot.rowY, w - 16, rowH, 8);
    ctx.fillStyle = slot.isWinner
      ? '#EEF2FF'
      : slot.participant
      ? '#F8FAFC'
      : '#F1F5F9';
    ctx.fill();

    ctx.lineWidth = slot.isWinner ? 1.5 : 1;
    ctx.strokeStyle = slot.isWinner ? '#3434FF' : '#E2E8F0';
    ctx.stroke();

    // Score box on right
    const scoreBoxW =
      match.decided_by === 'penalties' && slot.penaltyScore != null ? 44 : 28;
    const scoreX = x + w - 12 - scoreBoxW;
    drawRoundedRect(ctx, scoreX, slot.rowY + 3, scoreBoxW, rowH - 6, 6);
    ctx.fillStyle = slot.isWinner
      ? '#08088F'
      : isLive
      ? '#FFE4E6'
      : '#E2E8F0';
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (slot.score !== null && slot.score !== undefined) {
      ctx.font = '900 12px Inter, system-ui, -apple-system, sans-serif';
      ctx.fillStyle = slot.isWinner ? '#FFFF00' : isLive ? '#BE123C' : '#0F172A';
      const label =
        match.decided_by === 'penalties' && slot.penaltyScore != null
          ? `${slot.score}(${slot.penaltyScore})`
          : String(slot.score);
      ctx.fillText(label, scoreX + scoreBoxW / 2, slot.rowY + rowH / 2 + 0.5);
    } else {
      ctx.font = '700 11px monospace';
      ctx.fillStyle = '#94A3B8';
      ctx.fillText('-', scoreX + scoreBoxW / 2, slot.rowY + rowH / 2);
    }
    ctx.textAlign = 'left';

    // Seed pill + Name
    let textStartX = x + 15;
    if (slot.participant?.seed_number) {
      const seedText = `#${slot.participant.seed_number}`;
      ctx.font = '800 9px Inter, system-ui, -apple-system, sans-serif';
      const seedW = ctx.measureText(seedText).width + 8;
      drawRoundedRect(ctx, textStartX, slot.rowY + 7, seedW, rowH - 14, 4);
      ctx.fillStyle = '#DBEAFE';
      ctx.fill();
      ctx.fillStyle = '#08088F';
      ctx.fillText(seedText, textStartX + 4, slot.rowY + rowH / 2 + 0.5);
      textStartX += seedW + 6;
    }

    const displayName = slot.participant
      ? slot.participant.real_name || slot.participant.username
      : getPlaceholderLabel(match, slot.isSlotA, roundName);

    ctx.font = slot.participant
      ? `${slot.isWinner ? '800' : '700'} 11.5px Inter, system-ui, -apple-system, sans-serif`
      : 'italic 600 10px Inter, system-ui, -apple-system, sans-serif';
    ctx.fillStyle = slot.isWinner
      ? '#08088F'
      : slot.isLoser
      ? '#94A3B8'
      : slot.participant
      ? '#0F172A'
      : '#64748B';

    const maxNameW = Math.max(40, scoreX - textStartX - 8);
    ctx.fillText(fitText(ctx, displayName, maxNameW), textStartX, slot.rowY + rowH / 2 + 0.5);
  }

  ctx.restore();
}

function drawConnector(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number
) {
  const midX = (x1 + x2) / 2;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(midX, y1);
  ctx.lineTo(midX, y2);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = 'rgba(255, 255, 0, 0.42)';
  ctx.lineWidth = 2;
  ctx.stroke();
}

export async function generateBracketImageResult(
  bracket: BracketOverview,
  publicUrl?: string
): Promise<GeneratedBracketImage> {
  if (typeof document === 'undefined') {
    throw new Error('Bracket image generation is only supported in the browser.');
  }

  const knockoutRounds: RoundWithMatches[] = (bracket.rounds || [])
    .filter((r) => isKnockoutRoundName(r.name))
    .sort((a, b) => a.round_number - b.round_number);

  if (knockoutRounds.length === 0) {
    throw new Error('No knockout bracket rounds found to render.');
  }

  const maxRoundNum = Math.max(...knockoutRounds.map((r) => r.round_number));
  const prelimRounds = knockoutRounds.filter((r) => r.round_number < maxRoundNum);
  const grandFinalRound =
    knockoutRounds.find((r) => r.round_number === maxRoundNum) ||
    knockoutRounds[knockoutRounds.length - 1];
  const grandFinalMatch = grandFinalRound?.matches?.[0];

  const allMatches = knockoutRounds.flatMap((r) => r.matches || []);
  const completedCount = allMatches.filter(
    (m) => m.status === 'completed' || m.status === 'walkover'
  ).length;

  // Determine vertical capacity based on max half-matches in any prelim round
  const maxSideMatches = Math.max(
    1,
    ...prelimRounds.map((r) => Math.max(Math.ceil((r.matches?.length || 0) / 2), 1))
  );
  const treeContentH = Math.max(
    CHAMPION_BOX_H + 34 + FINAL_CARD_H + ROUND_HEADER_H + 30,
    maxSideMatches * CARD_H + Math.max(0, maxSideMatches - 1) * ROW_GAP + ROUND_HEADER_H + 24
  );

  const prelimColsCount = prelimRounds.length;
  const sideWidth =
    prelimColsCount > 0
      ? prelimColsCount * CARD_W + (prelimColsCount - 1) * COL_GAP
      : 0;
  const centerWidth = Math.max(FINAL_CARD_W, CHAMPION_BOX_W);

  const logicalW = Math.max(
    900,
    PAD_X * 2 +
      centerWidth +
      (prelimColsCount > 0 ? sideWidth * 2 + COL_GAP * 2 : 0)
  );
  const logicalH = HEADER_H + PAD_Y * 2 + treeContentH + FOOTER_H;

  const dpr = 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(logicalW * dpr);
  canvas.height = Math.round(logicalH * dpr);

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is not available.');
  }

  ctx.scale(dpr, dpr);

  // 1. Background Gradient + Subtle Grid Accent
  const bgGrad = ctx.createLinearGradient(0, 0, logicalW, logicalH);
  bgGrad.addColorStop(0, '#050548');
  bgGrad.addColorStop(0.5, '#1010C5');
  bgGrad.addColorStop(1, '#07075E');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, logicalW, logicalH);

  // Radial ambient glows
  const glowCenter = ctx.createRadialGradient(
    logicalW / 2,
    HEADER_H + treeContentH * 0.45,
    20,
    logicalW / 2,
    HEADER_H + treeContentH * 0.45,
    logicalW * 0.45
  );
  glowCenter.addColorStop(0, 'rgba(52, 52, 255, 0.45)');
  glowCenter.addColorStop(1, 'rgba(52, 52, 255, 0)');
  ctx.fillStyle = glowCenter;
  ctx.fillRect(0, 0, logicalW, logicalH);

  // Top yellow accent line
  ctx.fillStyle = '#FFFF00';
  ctx.fillRect(0, 0, logicalW, 4);

  // 2. Poster Header
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.fillRect(0, 4, logicalW, HEADER_H - 4);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, HEADER_H);
  ctx.lineTo(logicalW, HEADER_H);
  ctx.stroke();

  // Brand tag
  drawRoundedRect(ctx, PAD_X, 20, 212, 24, 12);
  ctx.fillStyle = '#FFFF00';
  ctx.fill();
  ctx.font = '900 10px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#08088F';
  ctx.textBaseline = 'middle';
  ctx.fillText('eFOOTBALL • PLAYOFF BRACKET', PAD_X + 12, 32);

  // Format tag
  const fmtText = formatFormatLabel(bracket.tournament.format);
  ctx.font = '800 10px Inter, system-ui, -apple-system, sans-serif';
  const fmtW = ctx.measureText(fmtText).width + 20;
  drawRoundedRect(ctx, PAD_X + 222, 20, fmtW, 24, 12);
  ctx.fillStyle = '#3434FF';
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(fmtText, PAD_X + 232, 32);

  // Completion badge on right
  const statsText = `${completedCount}/${allMatches.length} MATCHES COMPLETED`;
  ctx.font = '800 11px Inter, system-ui, -apple-system, sans-serif';
  const statsW = ctx.measureText(statsText).width + 24;
  drawRoundedRect(ctx, logicalW - PAD_X - statsW, 20, statsW, 26, 13);
  ctx.fillStyle = 'rgba(8, 8, 143, 0.9)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 0, 0.45)';
  ctx.stroke();
  ctx.fillStyle = '#FFFF00';
  ctx.fillText(statsText, logicalW - PAD_X - statsW + 12, 33);

  // Tournament Title
  ctx.font = '900 30px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(
    fitText(ctx, bracket.tournament.name.toUpperCase(), logicalW - PAD_X * 2),
    PAD_X,
    74
  );

  // Subtitle
  ctx.font = '600 12px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#D9DCFF';
  const statusLabel =
    bracket.tournament.status === 'completed'
      ? 'COMPLETED TOURNAMENT'
      : bracket.tournament.status.toUpperCase();
  ctx.fillText(
    `OFFICIAL KNOCKOUT STANDINGS & FIXTURE TREE  •  STATUS: ${statusLabel}`,
    PAD_X,
    98
  );

  // 3. Symmetrical Bracket Columns
  const treeTopY = HEADER_H + PAD_Y;
  const centerX = (logicalW - centerWidth) / 2;

  const leftMatchCoords: Array<Array<{ x: number; y: number; w: number; h: number }>> = [];
  const rightMatchCoords: Array<Array<{ x: number; y: number; w: number; h: number }>> = [];

  // LEFT WING
  prelimRounds.forEach((round, rIdx) => {
    const colX = PAD_X + rIdx * (CARD_W + COL_GAP);
    const halfCount = Math.ceil((round.matches?.length || 0) / 2);
    const leftMatches = (round.matches || [])
      .filter((m) => m.match_position <= halfCount)
      .sort((a, b) => a.match_position - b.match_position);

    // Round header pill
    drawRoundedRect(ctx, colX, treeTopY, CARD_W, ROUND_HEADER_H, 10);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
    ctx.fill();
    ctx.font = '900 11px Inter, system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#08088F';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(round.name.toUpperCase(), colX + CARD_W / 2, treeTopY + ROUND_HEADER_H / 2);
    ctx.textAlign = 'left';

    const colAreaY = treeTopY + ROUND_HEADER_H + 16;
    const colAreaH = treeContentH - ROUND_HEADER_H - 16;
    const count = Math.max(1, leftMatches.length);
    const slotH = colAreaH / count;

    const coords: Array<{ x: number; y: number; w: number; h: number }> = [];
    leftMatches.forEach((m, mIdx) => {
      const cardY = colAreaY + mIdx * slotH + (slotH - CARD_H) / 2;
      drawMatchBox(ctx, m, round.name, colX, cardY, CARD_W, CARD_H, false);
      coords.push({ x: colX, y: cardY, w: CARD_W, h: CARD_H });
    });
    leftMatchCoords.push(coords);
  });

  // RIGHT WING (reversed from inner SF out to outer R16)
  const reversedPrelim = [...prelimRounds].reverse();
  const rightStartX = centerX + centerWidth + COL_GAP;

  reversedPrelim.forEach((round, revIdx) => {
    const colX = rightStartX + revIdx * (CARD_W + COL_GAP);
    const halfCount = Math.ceil((round.matches?.length || 0) / 2);
    const rightMatches = (round.matches || [])
      .filter((m) => m.match_position > halfCount)
      .sort((a, b) => a.match_position - b.match_position);

    drawRoundedRect(ctx, colX, treeTopY, CARD_W, ROUND_HEADER_H, 10);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
    ctx.fill();
    ctx.font = '900 11px Inter, system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#08088F';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(round.name.toUpperCase(), colX + CARD_W / 2, treeTopY + ROUND_HEADER_H / 2);
    ctx.textAlign = 'left';

    const colAreaY = treeTopY + ROUND_HEADER_H + 16;
    const colAreaH = treeContentH - ROUND_HEADER_H - 16;
    const count = Math.max(1, rightMatches.length);
    const slotH = colAreaH / count;

    const coords: Array<{ x: number; y: number; w: number; h: number }> = [];
    rightMatches.forEach((m, mIdx) => {
      const cardY = colAreaY + mIdx * slotH + (slotH - CARD_H) / 2;
      drawMatchBox(ctx, m, round.name, colX, cardY, CARD_W, CARD_H, false);
      coords.push({ x: colX, y: cardY, w: CARD_W, h: CARD_H });
    });
    rightMatchCoords.push(coords);
  });

  // CENTER COLUMN: Champion + Grand Final
  const centerBlockTotalH = CHAMPION_BOX_H + 26 + ROUND_HEADER_H + 12 + FINAL_CARD_H;
  const centerTopY = treeTopY + Math.max(0, (treeContentH - centerBlockTotalH) / 2);

  // Champion Card
  drawRoundedRect(ctx, centerX, centerTopY, CHAMPION_BOX_W, CHAMPION_BOX_H, 20);
  const champGrad = ctx.createLinearGradient(
    centerX,
    centerTopY,
    centerX,
    centerTopY + CHAMPION_BOX_H
  );
  champGrad.addColorStop(0, '#0F172A');
  champGrad.addColorStop(0.5, '#0B2518');
  champGrad.addColorStop(1, '#020617');
  ctx.fillStyle = champGrad;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#F59E0B';
  ctx.stroke();

  drawRoundedRect(ctx, centerX + 44, centerTopY + 14, CHAMPION_BOX_W - 88, 22, 11);
  ctx.fillStyle = '#FBBF24';
  ctx.fill();
  ctx.font = '900 10px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#0F172A';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('🏆 TOURNAMENT CHAMPION', centerX + CHAMPION_BOX_W / 2, centerTopY + 25);

  const champName = bracket.tournament.championUser
    ? bracket.tournament.championUser.real_name || bracket.tournament.championUser.username
    : 'Winner TBD';
  ctx.font = '900 22px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#FDE047';
  ctx.fillText(
    fitText(ctx, champName, CHAMPION_BOX_W - 28),
    centerX + CHAMPION_BOX_W / 2,
    centerTopY + 66
  );

  ctx.font = '700 11px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = bracket.tournament.runnerUpUser ? '#CBD5E1' : '#FCD34D';
  const subChampText = bracket.tournament.runnerUpUser
    ? `Runner-Up: ${
        bracket.tournament.runnerUpUser.real_name ||
        bracket.tournament.runnerUpUser.username
      }`
    : 'Awaiting Grand Final Completion';
  ctx.fillText(
    fitText(ctx, subChampText, CHAMPION_BOX_W - 28),
    centerX + CHAMPION_BOX_W / 2,
    centerTopY + 102
  );
  ctx.textAlign = 'left';

  // Grand Final Badge & Card
  const finalHeaderY = centerTopY + CHAMPION_BOX_H + 22;
  const finalCardY = finalHeaderY + ROUND_HEADER_H + 10;

  drawRoundedRect(ctx, centerX + 34, finalHeaderY, centerWidth - 68, ROUND_HEADER_H, 10);
  ctx.fillStyle = '#FBBF24';
  ctx.fill();
  ctx.font = '900 11px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#0F172A';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(
    `⚡ ${(grandFinalRound?.name || 'GRAND FINAL').toUpperCase()}`,
    centerX + centerWidth / 2,
    finalHeaderY + ROUND_HEADER_H / 2
  );
  ctx.textAlign = 'left';

  if (grandFinalMatch) {
    drawMatchBox(
      ctx,
      grandFinalMatch,
      grandFinalRound?.name,
      centerX,
      finalCardY,
      FINAL_CARD_W,
      FINAL_CARD_H,
      true
    );
  }

  // 4. Draw Bracket Connector Lines
  // Left wing between rounds
  for (let r = 0; r < leftMatchCoords.length - 1; r++) {
    const curr = leftMatchCoords[r];
    const next = leftMatchCoords[r + 1];
    curr.forEach((box, idx) => {
      const targetBox = next[Math.floor(idx / 2)];
      if (targetBox) {
        drawConnector(
          ctx,
          box.x + box.w,
          box.y + box.h / 2,
          targetBox.x,
          targetBox.y + targetBox.h / 2
        );
      }
    });
  }
  // Last left prelim round -> Grand Final
  if (leftMatchCoords.length > 0 && grandFinalMatch) {
    const lastLeft = leftMatchCoords[leftMatchCoords.length - 1];
    lastLeft.forEach((box) => {
      drawConnector(
        ctx,
        box.x + box.w,
        box.y + box.h / 2,
        centerX,
        finalCardY + FINAL_CARD_H / 2
      );
    });
  }

  // Right wing between reversed rounds (from inner SF to outer R16)
  for (let r = 0; r < rightMatchCoords.length - 1; r++) {
    const inner = rightMatchCoords[r];
    const outer = rightMatchCoords[r + 1];
    outer.forEach((outerBox, idx) => {
      const targetInner = inner[Math.floor(idx / 2)];
      if (targetInner) {
        drawConnector(
          ctx,
          outerBox.x,
          outerBox.y + outerBox.h / 2,
          targetInner.x + targetInner.w,
          targetInner.y + targetInner.h / 2
        );
      }
    });
  }
  // Innermost right prelim round -> Grand Final
  if (rightMatchCoords.length > 0 && grandFinalMatch) {
    const firstRight = rightMatchCoords[0];
    firstRight.forEach((box) => {
      drawConnector(
        ctx,
        box.x,
        box.y + box.h / 2,
        centerX + FINAL_CARD_W,
        finalCardY + FINAL_CARD_H / 2
      );
    });
  }

  // 5. Footer Strip
  const footerY = logicalH - FOOTER_H;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
  ctx.fillRect(0, footerY, logicalW, FOOTER_H);
  ctx.font = '700 11px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#D9DCFF';
  ctx.textBaseline = 'middle';
  const footerLeft = publicUrl || `https://www.e-football.in/t/${bracket.tournament.id}`;
  ctx.fillText(footerLeft, PAD_X, footerY + FOOTER_H / 2);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#FFFF00';
  ctx.fillText(
    `Generated ${new Date().toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    })}`,
    logicalW - PAD_X,
    footerY + FOOTER_H / 2
  );
  ctx.textAlign = 'left';

  // Export PNG Blob
  const dataUrl = canvas.toDataURL('image/png');
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error('Failed to encode bracket PNG blob.'));
    }, 'image/png');
  });

  const safeSlug = bracket.tournament.name
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

  return {
    blob,
    dataUrl,
    filename: `${safeSlug || 'Tournament'}_Playoff_Bracket.png`,
    width: logicalW,
    height: logicalH,
  };
}
