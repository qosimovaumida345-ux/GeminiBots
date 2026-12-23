import { watchMotion, motionFrame, cancelMotion } from '../lib/motionClock';
import React, { useEffect, useId, useRef, useState } from 'react';

export type BotShape =
  | 'spark'
  | 'mini_bubble'
  | 'mini_bloom'
  | 'mini_star'
  | 'mini_kitty'
  | 'mini_clover'
  | 'mini_bulb'
  | 'mini_heart'
  | 'mini_totem'
  | 'orb'
  | 'squircle'
  | 'pebble'
  | 'capsule'
  | 'gem'
  | 'crystal'
  | 'dome'
  | 'cloud'
  | 'clover'
  | 'star'
  | 'teardrop'
  | 'shield'
  | 'hexagon'
  | 'prism'
  | 'cat'
  | 'fox'
  | 'bunny'
  | 'owl'
  | 'alien'
  | 'robot'
  | 'crown'
  | 'spiral'
  | 'aurora_kite'
  | 'frost_flake'
  | 'nebula_orb'
  | 'cyber_owl'
  | 'mecha_helm'
  | 'lotus_bloom'
  | 'comet_drop'
  | 'citadel_crest'
  | 'quantum_ring'
  | 'valkyrie_wing';

export type BotFinish =
  | 'gemini_spark'
  | 'mini_lavender'
  | 'mini_mint'
  | 'mini_sunshine'
  | 'mini_bubblegum'
  | 'mini_sky'
  | 'mini_tangerine'
  | 'mini_periwinkle'
  | 'studio_obsidian'
  | 'titanium_slate'
  | 'ceramic_pearl'
  | 'cobalt_glass'
  | 'indigo_glass'
  | 'emerald_crystal'
  | 'bronze_satin'
  | 'gemini_rainbow'
  | 'aurora_borealis'
  | 'cyber_neon'
  | 'sunset_coral'
  | 'violet_nebula'
  | 'obsidian_prism'
  | 'sakura_rose'
  | 'gold_aurelia'
  | 'glacier_frost'
  | 'aurora_crystal'
  | 'champagne_gold'
  | 'starlight_pearl'
  | 'cryo_mint'
  | 'midnight_velvet'
  | 'frost_sapphire';

export type BotMood =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'happy'
  | 'waiting'
  | 'error'
  | 'sleeping';

export const BOT_MOODS: readonly BotMood[] = [
  'idle',
  'listening',
  'thinking',
  'working',
  'happy',
  'waiting',
  'error',
  'sleeping',
] as const;

export interface BotAvatarConfig {
  shape: BotShape;
  finish: BotFinish;
}

export const BOT_SHAPES: { id: BotShape; label: string; path: string }[] = [
  {
    id: 'spark',
    label: 'Spark',
    path: 'M60 11 C63 39 74 50 105 56 C74 62 63 73 60 101 C57 73 46 62 15 56 C46 50 57 39 60 11 Z',
  },
  {
    id: 'mini_bubble',
    label: 'Mini Bubble',
    path: 'M26 24 C45 14 78 14 95 29 C106 39 106 67 93 79 C81 90 54 92 38 86 L20 96 L27 78 C15 66 15 35 26 24 Z',
  },
  {
    id: 'mini_bloom',
    label: 'Mini Bloom',
    path: 'M60 14 C69 14 75 21 82 22 C90 23 96 30 95 39 C94 46 102 52 102 60 C102 68 94 74 95 81 C96 90 90 97 82 98 C75 99 69 102 60 102 C51 102 45 99 38 98 C30 97 24 90 25 81 C26 74 18 68 18 60 C18 52 26 46 25 39 C24 30 30 23 38 22 C45 21 51 14 60 14 Z',
  },
  {
    id: 'mini_star',
    label: 'Mini Star',
    path: 'M60 13 Q65 13 68 20 L76 38 L95 40 Q102 42 100 49 L86 64 L90 85 Q90 92 83 90 L60 79 L37 90 Q30 92 30 85 L34 64 L20 49 Q18 42 25 40 L44 38 L52 20 Q55 13 60 13 Z',
  },
  {
    id: 'mini_kitty',
    label: 'Mini Kitty',
    path: 'M27 19 Q34 15 41 25 Q60 19 79 25 Q86 15 93 19 Q102 36 100 59 C100 84 84 96 60 96 C36 96 20 84 20 59 Q18 36 27 19 Z',
  },
  {
    id: 'mini_clover',
    label: 'Mini Clover',
    path: 'M39 17 C50 17 57 24 60 31 C63 24 70 17 81 17 C96 17 103 29 101 44 C100 51 96 55 92 58 C97 62 101 68 100 77 C98 90 86 98 73 96 C66 95 62 91 60 86 C58 91 54 95 47 96 C34 98 22 90 20 77 C19 68 23 62 28 58 C24 55 20 51 19 44 C17 29 24 17 39 17 Z',
  },
  {
    id: 'mini_bulb',
    label: 'Mini Puff',
    path: 'M60 15 C84 15 99 31 99 54 C99 71 91 81 80 86 C77 95 70 99 60 99 C50 99 43 95 40 86 C29 81 21 71 21 54 C21 31 36 15 60 15 Z',
  },
  {
    id: 'mini_heart',
    label: 'Mini Heart',
    path: 'M60 31 C49 17 23 20 20 44 C17 67 42 87 60 97 C78 87 103 67 100 44 C97 20 71 17 60 31 Z',
  },
  {
    id: 'mini_totem',
    label: 'Mini Totem',
    path: 'M30 33 L90 33 C101 33 106 42 106 54 C106 66 101 74 90 74 L30 74 C19 74 14 66 14 54 C14 42 19 33 30 33 Z',
  },
  {
    id: 'orb',
    label: 'Orb',
    path: 'M60 17 A39 39 0 1 0 60 95 A39 39 0 1 0 60 17 Z',
  },
  {
    id: 'squircle',
    label: 'Squircle',
    path: 'M60 17 C86 17 99 30 99 56 C99 82 86 95 60 95 C34 95 21 82 21 56 C21 30 34 17 60 17 Z',
  },
  {
    id: 'pebble',
    label: 'Pebble',
    path: 'M60 21 C85 21 102 35 101 56 C100 78 84 91 60 91 C36 91 19 78 19 56 C19 35 35 21 60 21 Z',
  },
  {
    id: 'capsule',
    label: 'Capsule',
    path: 'M60 13 C79 13 94 28 94 47 L94 65 C94 84 79 99 60 99 C41 99 26 84 26 65 L26 47 C26 28 41 13 60 13 Z',
  },
  {
    id: 'gem',
    label: 'Gem',
    path: 'M56 15 Q60 13 64 15 L94 31 Q99 34 99 40 L99 69 Q99 75 94 78 L64 96 Q60 99 56 96 L26 78 Q21 75 21 69 L21 40 Q21 34 26 31 Z',
  },
  {
    id: 'crystal',
    label: 'Crystal',
    path: 'M60 13 L95 33 L95 78 L60 99 L25 78 L25 33 Z',
  },
  {
    id: 'dome',
    label: 'Dome',
    path: 'M21 65 C21 33 36 16 60 16 C84 16 99 33 99 65 L99 77 C99 88 90 95 78 95 L42 95 C30 95 21 88 21 77 Z',
  },
  {
    id: 'cloud',
    label: 'Cloud',
    path: 'M42 26 C52 15 70 15 80 26 C94 26 104 37 104 51 C104 61 98 69 98 72 C100 84 90 92 78 92 L42 92 C30 92 20 84 22 72 C22 69 16 61 16 51 C16 37 26 26 42 26 Z',
  },
  {
    id: 'clover',
    label: 'Clover',
    path: 'M60 22 C73 11 91 17 91 34 C106 38 108 58 95 66 C100 82 86 97 70 90 C65 99 55 99 50 90 C34 97 20 82 25 66 C12 58 14 38 29 34 C29 17 47 11 60 22 Z',
  },
  {
    id: 'star',
    label: 'Spark',
    path: 'M60 13 C68 33 78 44 103 56 C78 68 68 79 60 99 C52 79 42 68 17 56 C42 44 52 33 60 13 Z',
  },
  {
    id: 'teardrop',
    label: 'Droplet',
    path: 'M60 14 C75 31 98 48 98 68 C98 86 81 97 60 97 C39 97 22 86 22 68 C22 48 45 31 60 14 Z',
  },
  {
    id: 'shield',
    label: 'Shield',
    path: 'M24 28 C24 22 29 18 36 18 L84 18 C91 18 96 22 96 28 L96 54 C96 76 79 91 60 98 C41 91 24 76 24 54 Z',
  },
  {
    id: 'hexagon',
    label: 'Hexagon',
    path: 'M36 19 L84 19 L104 56 L84 93 L36 93 L16 56 Z',
  },
  {
    id: 'prism',
    label: 'Prism',
    path: 'M60 14 L98 45 L84 95 L36 95 L22 45 Z',
  },
  {
    id: 'cat',
    label: 'Cat',
    path: 'M28 20 Q32 14 40 24 C46 21 74 21 80 24 Q88 14 92 20 L95 45 C101 58 98 83 84 91 C71 97 49 97 36 91 C22 83 19 58 25 45 Z',
  },
  {
    id: 'fox',
    label: 'Fox',
    path: 'M24 17 Q31 15 44 26 L76 26 Q89 15 96 17 L99 49 C100 71 81 89 60 98 C39 89 20 71 21 49 Z',
  },
  {
    id: 'bunny',
    label: 'Bunny',
    path: 'M42 10 C50 10 53 22 53 28 L67 28 C67 22 70 10 78 10 C86 10 88 26 84 36 C96 44 100 62 96 77 C91 91 77 97 60 97 C43 97 29 91 24 77 C20 62 24 44 36 36 C32 26 34 10 42 10 Z',
  },
  {
    id: 'owl',
    label: 'Owl',
    path: 'M26 24 Q33 17 44 25 C51 22 69 22 76 25 Q87 17 94 24 C101 39 102 68 92 84 C82 95 70 97 60 97 C50 97 38 95 28 84 C18 68 19 39 26 24 Z',
  },
  {
    id: 'alien',
    label: 'Cosmic',
    path: 'M60 15 C84 15 101 31 101 52 C101 74 80 97 60 97 C40 97 19 74 19 52 C19 31 36 15 60 15 Z',
  },
  {
    id: 'robot',
    label: 'Mecha',
    path: 'M34 22 L86 22 Q98 22 98 34 L98 78 Q98 92 84 92 L36 92 Q22 92 22 78 L22 34 Q22 22 34 22 Z',
  },
  {
    id: 'crown',
    label: 'Crown',
    path: 'M22 32 L38 45 L60 19 L82 45 L98 32 L98 76 Q98 93 80 93 L40 93 Q22 93 22 76 Z',
  },
  {
    id: 'spiral',
    label: 'Orbit',
    path: 'M60 16 C83 14 100 32 100 54 C100 78 82 96 58 96 C34 96 18 80 18 57 C18 35 37 18 60 16 Z',
  },
  {
    id: 'aurora_kite',
    label: 'Aurora Kite',
    path: 'M60 13 L99 44 L86 85 Q60 100 34 85 L21 44 Z',
  },
  {
    id: 'frost_flake',
    label: 'Frost Star',
    path: 'M60 14 L72 28 L93 26 L88 46 L102 58 L88 70 L93 88 L72 86 L60 99 L48 86 L27 88 L32 70 L18 58 L32 46 L27 26 L48 28 Z',
  },
  {
    id: 'nebula_orb',
    label: 'Nebula',
    path: 'M60 17 C81 17 97 30 98 48 C105 56 104 68 95 75 C87 91 74 97 60 97 C46 97 33 91 25 75 C16 68 15 56 22 48 C23 30 39 17 60 17 Z',
  },
  {
    id: 'cyber_owl',
    label: 'Cyber Owl',
    path: 'M24 22 L43 30 Q60 22 77 30 L96 22 L100 56 Q100 94 60 97 Q20 94 20 56 Z',
  },
  {
    id: 'mecha_helm',
    label: 'Vanguard',
    path: 'M36 18 L84 18 L99 39 L95 78 L75 95 L45 95 L25 78 L21 39 Z',
  },
  {
    id: 'lotus_bloom',
    label: 'Lotus',
    path: 'M60 14 C73 24 81 26 95 29 C102 44 102 68 89 83 C78 94 68 97 60 97 C52 97 42 94 31 83 C18 68 18 44 25 29 C39 26 47 24 60 14 Z',
  },
  {
    id: 'comet_drop',
    label: 'Comet',
    path: 'M60 14 Q89 24 97 52 C102 76 84 96 60 96 C36 96 18 76 23 52 Q31 24 60 14 Z',
  },
  {
    id: 'citadel_crest',
    label: 'Citadel',
    path: 'M28 21 L44 21 L49 29 L71 29 L76 21 L92 21 Q101 34 99 64 Q97 92 60 97 Q23 92 21 64 Q19 34 28 21 Z',
  },
  {
    id: 'quantum_ring',
    label: 'Quantum',
    path: 'M42 18 L78 18 Q100 22 100 44 L100 68 Q100 94 74 96 L46 96 Q20 94 20 68 L20 44 Q20 22 42 18 Z',
  },
  {
    id: 'valkyrie_wing',
    label: 'Valkyrie',
    path: 'M17 28 L42 36 Q60 19 78 36 L103 28 L94 67 Q84 94 60 97 Q36 94 26 67 Z',
  },
];

export interface BotFaceMetrics {
  eyeBaseY: number;
  eyeSpacingHalf: number;
  eyeScale: number;
  maxGazeX: number;
  maxGazeY: number;
  browOffsetY: number;
  blushOffsetX: number;
  blushOffsetY: number;
  mouthOffsetY: number;
}

const BOT_FACE_METRICS: Record<BotShape, BotFaceMetrics> = {
  spark:         { eyeBaseY: 56, eyeSpacingHalf: 7.2,  eyeScale: 0.76, maxGazeX: 1.5, maxGazeY: 1.0, browOffsetY: 6.8, blushOffsetX: 11.4, blushOffsetY: 4.8, mouthOffsetY: 8.4 },
  mini_bubble:   { eyeBaseY: 52, eyeSpacingHalf: 10.6, eyeScale: 0.88, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.2, blushOffsetY: 8.2, mouthOffsetY: 11.4 },
  mini_bloom:    { eyeBaseY: 50, eyeSpacingHalf: 10.4, eyeScale: 0.86, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 18.8, blushOffsetY: 7.8, mouthOffsetY: 11.0 },
  mini_star:     { eyeBaseY: 54, eyeSpacingHalf: 9.0,  eyeScale: 0.80, maxGazeX: 1.8, maxGazeY: 1.2, browOffsetY: 7.2, blushOffsetX: 15.6, blushOffsetY: 6.6, mouthOffsetY: 10.0 },
  mini_kitty:    { eyeBaseY: 56, eyeSpacingHalf: 10.4, eyeScale: 0.86, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.0, blushOffsetY: 8.2, mouthOffsetY: 11.4 },
  mini_clover:   { eyeBaseY: 56, eyeSpacingHalf: 9.6,  eyeScale: 0.82, maxGazeX: 1.9, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 17.4, blushOffsetY: 7.6, mouthOffsetY: 10.8 },
  mini_bulb:     { eyeBaseY: 51, eyeSpacingHalf: 10.2, eyeScale: 0.86, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 18.4, blushOffsetY: 7.8, mouthOffsetY: 11.2 },
  mini_heart:    { eyeBaseY: 53, eyeSpacingHalf: 9.4,  eyeScale: 0.82, maxGazeX: 1.8, maxGazeY: 1.2, browOffsetY: 7.8, blushOffsetX: 16.8, blushOffsetY: 7.2, mouthOffsetY: 10.6 },
  mini_totem:    { eyeBaseY: 52, eyeSpacingHalf: 9.6,  eyeScale: 0.78, maxGazeX: 1.9, maxGazeY: 1.1, browOffsetY: 7.2, blushOffsetX: 18.0, blushOffsetY: 6.4, mouthOffsetY: 9.8 },
  orb:           { eyeBaseY: 55, eyeSpacingHalf: 11.0, eyeScale: 0.88, maxGazeX: 2.3, maxGazeY: 1.5, browOffsetY: 8.4, blushOffsetX: 19.8, blushOffsetY: 8.4, mouthOffsetY: 11.8 },
  squircle:      { eyeBaseY: 55, eyeSpacingHalf: 11.2, eyeScale: 0.88, maxGazeX: 2.3, maxGazeY: 1.5, browOffsetY: 8.4, blushOffsetX: 20.2, blushOffsetY: 8.4, mouthOffsetY: 11.8 },
  pebble:        { eyeBaseY: 55, eyeSpacingHalf: 11.4, eyeScale: 0.88, maxGazeX: 2.4, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 20.6, blushOffsetY: 8.2, mouthOffsetY: 11.6 },
  capsule:       { eyeBaseY: 55, eyeSpacingHalf: 10.0, eyeScale: 0.84, maxGazeX: 2.0, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 17.6, blushOffsetY: 8.0, mouthOffsetY: 11.4 },
  gem:           { eyeBaseY: 55, eyeSpacingHalf: 10.8, eyeScale: 0.86, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.4, blushOffsetY: 8.0, mouthOffsetY: 11.4 },
  crystal:       { eyeBaseY: 55, eyeSpacingHalf: 9.8,  eyeScale: 0.83, maxGazeX: 1.9, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 17.4, blushOffsetY: 7.8, mouthOffsetY: 11.0 },
  dome:          { eyeBaseY: 57, eyeSpacingHalf: 10.8, eyeScale: 0.88, maxGazeX: 2.2, maxGazeY: 1.5, browOffsetY: 8.2, blushOffsetX: 19.4, blushOffsetY: 8.4, mouthOffsetY: 11.8 },
  cloud:         { eyeBaseY: 55, eyeSpacingHalf: 11.4, eyeScale: 0.88, maxGazeX: 2.4, maxGazeY: 1.5, browOffsetY: 8.2, blushOffsetX: 20.4, blushOffsetY: 8.4, mouthOffsetY: 11.6 },
  clover:        { eyeBaseY: 55, eyeSpacingHalf: 10.6, eyeScale: 0.85, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 19.0, blushOffsetY: 8.0, mouthOffsetY: 11.2 },
  star:          { eyeBaseY: 56, eyeSpacingHalf: 8.8,  eyeScale: 0.78, maxGazeX: 1.7, maxGazeY: 1.1, browOffsetY: 7.4, blushOffsetX: 14.2, blushOffsetY: 5.4, mouthOffsetY: 9.6 },
  teardrop:      { eyeBaseY: 62, eyeSpacingHalf: 9.8,  eyeScale: 0.84, maxGazeX: 2.0, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 17.8, blushOffsetY: 7.8, mouthOffsetY: 11.2 },
  shield:        { eyeBaseY: 53, eyeSpacingHalf: 10.2, eyeScale: 0.85, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 18.2, blushOffsetY: 7.8, mouthOffsetY: 11.2 },
  hexagon:       { eyeBaseY: 56, eyeSpacingHalf: 11.2, eyeScale: 0.88, maxGazeX: 2.3, maxGazeY: 1.5, browOffsetY: 8.2, blushOffsetX: 20.0, blushOffsetY: 8.2, mouthOffsetY: 11.4 },
  prism:         { eyeBaseY: 57, eyeSpacingHalf: 10.0, eyeScale: 0.84, maxGazeX: 2.0, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 17.6, blushOffsetY: 7.8, mouthOffsetY: 11.0 },
  cat:           { eyeBaseY: 57, eyeSpacingHalf: 10.6, eyeScale: 0.86, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 18.8, blushOffsetY: 8.0, mouthOffsetY: 11.4 },
  fox:           { eyeBaseY: 55, eyeSpacingHalf: 10.4, eyeScale: 0.85, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 18.4, blushOffsetY: 7.8, mouthOffsetY: 11.0 },
  bunny:         { eyeBaseY: 59, eyeSpacingHalf: 10.4, eyeScale: 0.86, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 18.4, blushOffsetY: 8.0, mouthOffsetY: 11.4 },
  owl:           { eyeBaseY: 55, eyeSpacingHalf: 10.8, eyeScale: 0.88, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.2, blushOffsetY: 8.2, mouthOffsetY: 13.8 },
  alien:         { eyeBaseY: 54, eyeSpacingHalf: 10.8, eyeScale: 0.88, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.2, blushOffsetY: 8.2, mouthOffsetY: 11.6 },
  robot:         { eyeBaseY: 56, eyeSpacingHalf: 11.2, eyeScale: 0.88, maxGazeX: 2.3, maxGazeY: 1.5, browOffsetY: 8.4, blushOffsetX: 20.0, blushOffsetY: 8.4, mouthOffsetY: 11.8 },
  crown:         { eyeBaseY: 63, eyeSpacingHalf: 10.2, eyeScale: 0.84, maxGazeX: 2.0, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 18.6, blushOffsetY: 8.0, mouthOffsetY: 11.4 },
  spiral:        { eyeBaseY: 55, eyeSpacingHalf: 10.8, eyeScale: 0.87, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.4, blushOffsetY: 8.2, mouthOffsetY: 11.6 },
  aurora_kite:   { eyeBaseY: 56, eyeSpacingHalf: 9.8,  eyeScale: 0.82, maxGazeX: 1.9, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 17.0, blushOffsetY: 7.4, mouthOffsetY: 10.8 },
  frost_flake:   { eyeBaseY: 57, eyeSpacingHalf: 9.8,  eyeScale: 0.82, maxGazeX: 1.9, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 17.2, blushOffsetY: 7.6, mouthOffsetY: 10.8 },
  nebula_orb:    { eyeBaseY: 56, eyeSpacingHalf: 11.0, eyeScale: 0.88, maxGazeX: 2.2, maxGazeY: 1.5, browOffsetY: 8.2, blushOffsetX: 19.6, blushOffsetY: 8.4, mouthOffsetY: 11.8 },
  cyber_owl:     { eyeBaseY: 56, eyeSpacingHalf: 10.8, eyeScale: 0.86, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.0, blushOffsetY: 8.2, mouthOffsetY: 11.6 },
  mecha_helm:    { eyeBaseY: 55, eyeSpacingHalf: 10.6, eyeScale: 0.86, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 18.8, blushOffsetY: 8.0, mouthOffsetY: 11.4 },
  lotus_bloom:   { eyeBaseY: 55, eyeSpacingHalf: 10.8, eyeScale: 0.87, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.2, blushOffsetY: 8.2, mouthOffsetY: 11.6 },
  comet_drop:    { eyeBaseY: 58, eyeSpacingHalf: 10.4, eyeScale: 0.85, maxGazeX: 2.1, maxGazeY: 1.4, browOffsetY: 8.0, blushOffsetX: 18.4, blushOffsetY: 8.0, mouthOffsetY: 11.4 },
  citadel_crest: { eyeBaseY: 57, eyeSpacingHalf: 10.8, eyeScale: 0.86, maxGazeX: 2.2, maxGazeY: 1.4, browOffsetY: 8.2, blushOffsetX: 19.2, blushOffsetY: 8.2, mouthOffsetY: 11.6 },
  quantum_ring:  { eyeBaseY: 56, eyeSpacingHalf: 11.2, eyeScale: 0.88, maxGazeX: 2.3, maxGazeY: 1.5, browOffsetY: 8.4, blushOffsetX: 20.0, blushOffsetY: 8.4, mouthOffsetY: 11.8 },
  valkyrie_wing: { eyeBaseY: 59, eyeSpacingHalf: 10.0, eyeScale: 0.83, maxGazeX: 1.9, maxGazeY: 1.3, browOffsetY: 7.8, blushOffsetX: 17.6, blushOffsetY: 7.8, mouthOffsetY: 11.2 },
};

export function getBotFaceMetrics(shape: BotShape): BotFaceMetrics {
  return BOT_FACE_METRICS[shape] || BOT_FACE_METRICS.spark;
}

function clampGaze(value: number, limit: number): number {
  return Math.max(-limit, Math.min(limit, value));
}

interface FinishPalette {
  id: BotFinish;
  label: string;
  swatch: string;
  top: string;
  mid?: string;
  bottom: string;
  rim: string;
  visorFill: string;
  visorStroke: string;
  eyeColor: string;
  catchlight: string;
  animated?: boolean;
  cycleHues?: [string, string, string];
}

export const BOT_FINISHES: FinishPalette[] = [
  {
    id: 'gemini_spark',
    label: 'Gemini Spark',
    swatch: 'linear-gradient(135deg, #38BDF8, #6366F1 50%, #A855F7 85%, #22D3EE)',
    top: '#38BDF8',
    mid: '#6366F1',
    bottom: '#A855F7',
    rim: 'rgba(224, 242, 254, 0.85)',
    visorFill: 'rgba(15, 23, 42, 0.3)',
    visorStroke: 'rgba(224, 242, 254, 0.45)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(224, 242, 254, 0.96)',
    animated: true,
    cycleHues: ['#38BDF8', '#6366F1', '#22D3EE'],
  },
  {
    id: 'mini_lavender',
    label: 'Lavender Pop',
    swatch: 'linear-gradient(135deg, #DDD6FE, #A78BFA 55%, #7C3AED)',
    top: '#DDD6FE',
    mid: '#A78BFA',
    bottom: '#7C3AED',
    rim: 'rgba(255, 255, 255, 0.8)',
    visorFill: 'rgba(30, 27, 75, 0.16)',
    visorStroke: 'rgba(255, 255, 255, 0.45)',
    eyeColor: '#1E1B4B',
    catchlight: 'rgba(255, 255, 255, 0.92)',
  },
  {
    id: 'mini_mint',
    label: 'Mint Jelly',
    swatch: 'linear-gradient(135deg, #A7F3D0, #34D399 55%, #059669)',
    top: '#A7F3D0',
    mid: '#34D399',
    bottom: '#059669',
    rim: 'rgba(236, 253, 245, 0.82)',
    visorFill: 'rgba(6, 78, 59, 0.16)',
    visorStroke: 'rgba(236, 253, 245, 0.45)',
    eyeColor: '#064E3B',
    catchlight: 'rgba(255, 255, 255, 0.94)',
  },
  {
    id: 'mini_sunshine',
    label: 'Sunbeam Gold',
    swatch: 'linear-gradient(135deg, #FEF08A, #FACC15 55%, #CA8A04)',
    top: '#FEF9C3',
    mid: '#FDE047',
    bottom: '#EAB308',
    rim: 'rgba(254, 249, 195, 0.9)',
    visorFill: 'rgba(66, 32, 6, 0.14)',
    visorStroke: 'rgba(255, 255, 255, 0.5)',
    eyeColor: '#422006',
    catchlight: 'rgba(255, 255, 255, 0.96)',
  },
  {
    id: 'mini_bubblegum',
    label: 'Bubblegum Rose',
    swatch: 'linear-gradient(135deg, #FBCFE8, #F472B6 55%, #DB2777)',
    top: '#FBCFE8',
    mid: '#F472B6',
    bottom: '#DB2777',
    rim: 'rgba(253, 242, 248, 0.84)',
    visorFill: 'rgba(80, 7, 36, 0.16)',
    visorStroke: 'rgba(255, 255, 255, 0.48)',
    eyeColor: '#500724',
    catchlight: 'rgba(255, 255, 255, 0.95)',
  },
  {
    id: 'mini_sky',
    label: 'Sky Mist',
    swatch: 'linear-gradient(135deg, #E0F2FE, #7DD3FC 55%, #3B82F6)',
    top: '#E0F2FE',
    mid: '#93C5FD',
    bottom: '#3B82F6',
    rim: 'rgba(240, 249, 255, 0.88)',
    visorFill: 'rgba(15, 23, 42, 0.15)',
    visorStroke: 'rgba(255, 255, 255, 0.52)',
    eyeColor: '#0F172A',
    catchlight: 'rgba(255, 255, 255, 0.96)',
  },
  {
    id: 'mini_tangerine',
    label: 'Tangerine Tang',
    swatch: 'linear-gradient(135deg, #FED7AA, #FB923C 55%, #EA580C)',
    top: '#FED7AA',
    mid: '#FB923C',
    bottom: '#EA580C',
    rim: 'rgba(255, 247, 237, 0.84)',
    visorFill: 'rgba(67, 20, 7, 0.16)',
    visorStroke: 'rgba(255, 255, 255, 0.46)',
    eyeColor: '#431407',
    catchlight: 'rgba(255, 255, 255, 0.95)',
  },
  {
    id: 'mini_periwinkle',
    label: 'Periwinkle Candy',
    swatch: 'linear-gradient(135deg, #E0E7FF, #818CF8 55%, #4F46E5)',
    top: '#E0E7FF',
    mid: '#818CF8',
    bottom: '#4F46E5',
    rim: 'rgba(238, 242, 255, 0.85)',
    visorFill: 'rgba(30, 27, 75, 0.16)',
    visorStroke: 'rgba(255, 255, 255, 0.48)',
    eyeColor: '#1E1B4B',
    catchlight: 'rgba(255, 255, 255, 0.95)',
  },
  {
    id: 'gemini_rainbow',
    label: 'Rainbow',
    swatch: 'linear-gradient(135deg, #3B82F6, #A855F7 48%, #EC4899 78%, #10B981)',
    top: '#3B82F6',
    mid: '#A855F7',
    bottom: '#EC4899',
    rim: 'rgba(255, 255, 255, 0.55)',
    visorFill: 'rgba(11, 13, 22, 0.44)',
    visorStroke: 'rgba(255, 255, 255, 0.28)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(186, 230, 253, 0.85)',
    animated: true,
    cycleHues: ['#3B82F6', '#A855F7', '#EC4899'],
  },
  {
    id: 'aurora_borealis',
    label: 'Aurora',
    swatch: 'linear-gradient(135deg, #06B6D4, #10B981 52%, #6366F1)',
    top: '#06B6D4',
    mid: '#10B981',
    bottom: '#4F46E5',
    rim: 'rgba(167, 243, 208, 0.5)',
    visorFill: 'rgba(6, 22, 28, 0.44)',
    visorStroke: 'rgba(103, 232, 249, 0.25)',
    eyeColor: '#ECFDF5',
    catchlight: 'rgba(103, 232, 249, 0.8)',
    animated: true,
    cycleHues: ['#06B6D4', '#10B981', '#6366F1'],
  },
  {
    id: 'cyber_neon',
    label: 'Cyber Neon',
    swatch: 'linear-gradient(135deg, #00F0FF, #7C3AED 55%, #F43F5E)',
    top: '#00D9F5',
    mid: '#6D28D9',
    bottom: '#E11D48',
    rim: 'rgba(0, 240, 255, 0.55)',
    visorFill: 'rgba(8, 10, 20, 0.56)',
    visorStroke: 'rgba(0, 240, 255, 0.35)',
    eyeColor: '#67E8F9',
    catchlight: '#FFFFFF',
    animated: true,
    cycleHues: ['#00F0FF', '#8B5CF6', '#F43F5E'],
  },
  {
    id: 'sunset_coral',
    label: 'Sunset',
    swatch: 'linear-gradient(135deg, #F97316, #EC4899 55%, #7C3AED)',
    top: '#FB923C',
    mid: '#F43F5E',
    bottom: '#9333EA',
    rim: 'rgba(255, 228, 210, 0.48)',
    visorFill: 'rgba(28, 11, 20, 0.42)',
    visorStroke: 'rgba(255, 255, 255, 0.2)',
    eyeColor: '#FFF7ED',
    catchlight: 'rgba(254, 215, 170, 0.8)',
    animated: true,
    cycleHues: ['#F97316', '#EC4899', '#8B5CF6'],
  },
  {
    id: 'violet_nebula',
    label: 'Nebula',
    swatch: 'linear-gradient(135deg, #8B5CF6, #D946EF 55%, #3B82F6)',
    top: '#8B5CF6',
    mid: '#D946EF',
    bottom: '#3B82F6',
    rim: 'rgba(233, 213, 255, 0.48)',
    visorFill: 'rgba(18, 9, 34, 0.45)',
    visorStroke: 'rgba(216, 180, 254, 0.26)',
    eyeColor: '#FAF5FF',
    catchlight: 'rgba(240, 171, 252, 0.85)',
    animated: true,
    cycleHues: ['#8B5CF6', '#EC4899', '#38BDF8'],
  },
  {
    id: 'sakura_rose',
    label: 'Sakura',
    swatch: 'linear-gradient(135deg, #FDA4AF, #EC4899)',
    top: '#FBCFE8',
    mid: '#F472B6',
    bottom: '#DB2777',
    rim: 'rgba(255, 255, 255, 0.56)',
    visorFill: 'rgba(46, 12, 28, 0.36)',
    visorStroke: 'rgba(255, 255, 255, 0.25)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 241, 242, 0.85)',
  },
  {
    id: 'gold_aurelia',
    label: 'Solar Gold',
    swatch: 'linear-gradient(135deg, #FDE047, #F59E0B 55%, #B45309)',
    top: '#FDE047',
    mid: '#F59E0B',
    bottom: '#B45309',
    rim: 'rgba(254, 249, 195, 0.6)',
    visorFill: 'rgba(30, 20, 6, 0.46)',
    visorStroke: 'rgba(254, 240, 138, 0.28)',
    eyeColor: '#FEFCE8',
    catchlight: 'rgba(255, 255, 255, 0.8)',
  },
  {
    id: 'obsidian_prism',
    label: 'Prism',
    swatch: 'linear-gradient(135deg, #1E293B, #0F172A 55%, #38BDF8)',
    top: '#334155',
    mid: '#1E293B',
    bottom: '#0F172A',
    rim: 'rgba(56, 189, 248, 0.58)',
    visorFill: 'rgba(4, 8, 18, 0.62)',
    visorStroke: 'rgba(125, 211, 252, 0.32)',
    eyeColor: '#38BDF8',
    catchlight: '#FFFFFF',
    animated: true,
    cycleHues: ['#38BDF8', '#A78BFA', '#34D399'],
  },
  {
    id: 'cobalt_glass',
    label: 'Cobalt',
    swatch: 'linear-gradient(135deg, #3A72EB, #1B429E)',
    top: '#3B73EC',
    bottom: '#1A429D',
    rim: 'rgba(255, 255, 255, 0.28)',
    visorFill: 'rgba(10, 22, 54, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.16)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.55)',
  },
  {
    id: 'indigo_glass',
    label: 'Indigo',
    swatch: 'linear-gradient(135deg, #625AE2, #38309A)',
    top: '#635BE3',
    bottom: '#372F98',
    rim: 'rgba(255, 255, 255, 0.26)',
    visorFill: 'rgba(17, 14, 48, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.14)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.5)',
  },
  {
    id: 'emerald_crystal',
    label: 'Emerald',
    swatch: 'linear-gradient(135deg, #34D399, #065F46)',
    top: '#34D399',
    bottom: '#065F46',
    rim: 'rgba(255, 255, 255, 0.3)',
    visorFill: 'rgba(7, 30, 22, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.15)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.55)',
  },
  {
    id: 'bronze_satin',
    label: 'Bronze',
    swatch: 'linear-gradient(135deg, #C07A4E, #7A4426)',
    top: '#C07A4E',
    bottom: '#794326',
    rim: 'rgba(255, 255, 255, 0.24)',
    visorFill: 'rgba(34, 18, 10, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.13)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.48)',
  },
  {
    id: 'titanium_slate',
    label: 'Titanium',
    swatch: 'linear-gradient(135deg, #64748B, #334155)',
    top: '#64748B',
    mid: '#475569',
    bottom: '#1E293B',
    rim: 'rgba(226, 232, 240, 0.36)',
    visorFill: 'rgba(9, 13, 24, 0.5)',
    visorStroke: 'rgba(148, 163, 184, 0.25)',
    eyeColor: '#F8FAFC',
    catchlight: 'rgba(186, 230, 253, 0.72)',
  },
  {
    id: 'ceramic_pearl',
    label: 'Porcelain',
    swatch: 'linear-gradient(135deg, #F8FAFC, #CBD5E1)',
    top: '#F8FAFC',
    bottom: '#CBD5E1',
    rim: 'rgba(255, 255, 255, 0.78)',
    visorFill: 'rgba(15, 23, 42, 0.12)',
    visorStroke: 'rgba(15, 23, 42, 0.14)',
    eyeColor: '#0F172A',
    catchlight: 'rgba(255, 255, 255, 0.75)',
  },
  {
    id: 'studio_obsidian',
    label: 'Graphite',
    swatch: 'linear-gradient(135deg, #334155, #111827)',
    top: '#3B4254',
    mid: '#1F2433',
    bottom: '#0F121A',
    rim: 'rgba(148, 163, 184, 0.34)',
    visorFill: 'rgba(6, 8, 15, 0.56)',
    visorStroke: 'rgba(148, 163, 184, 0.22)',
    eyeColor: '#E0F2FE',
    catchlight: 'rgba(125, 211, 252, 0.78)',
  },
  {
    id: 'glacier_frost',
    label: 'Glacier Frost',
    swatch: 'linear-gradient(135deg, #E0F2FE, #7DD3FC 55%, #0284C7)',
    top: '#E0F2FE',
    mid: '#7DD3FC',
    bottom: '#0284C7',
    rim: 'rgba(248, 252, 255, 0.85)',
    visorFill: 'rgba(8, 28, 48, 0.42)',
    visorStroke: 'rgba(224, 242, 254, 0.58)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(224, 242, 254, 0.94)',
    animated: true,
    cycleHues: ['#E0F2FE', '#38BDF8', '#7DD3FC'],
  },
  {
    id: 'aurora_crystal',
    label: 'Aurora Crystal',
    swatch: 'linear-gradient(135deg, #22D3EE, #34D399 50%, #A78BFA)',
    top: '#22D3EE',
    mid: '#34D399',
    bottom: '#6366F1',
    rim: 'rgba(167, 243, 208, 0.72)',
    visorFill: 'rgba(10, 18, 34, 0.48)',
    visorStroke: 'rgba(167, 243, 208, 0.36)',
    eyeColor: '#ECFEFF',
    catchlight: 'rgba(110, 231, 183, 0.88)',
    animated: true,
    cycleHues: ['#22D3EE', '#34D399', '#818CF8'],
  },
  {
    id: 'champagne_gold',
    label: 'Champagne Gold',
    swatch: 'linear-gradient(135deg, #FEF3C7, #FBBF24 52%, #B45309)',
    top: '#FEF3C7',
    mid: '#F59E0B',
    bottom: '#92400E',
    rim: 'rgba(254, 243, 199, 0.78)',
    visorFill: 'rgba(24, 16, 8, 0.52)',
    visorStroke: 'rgba(253, 230, 138, 0.45)',
    eyeColor: '#FFFBEB',
    catchlight: 'rgba(253, 224, 71, 0.88)',
  },
  {
    id: 'starlight_pearl',
    label: 'Starlight Pearl',
    swatch: 'linear-gradient(135deg, #F5F3FF, #BAE6FD 55%, #C4B5FD)',
    top: '#F5F3FF',
    mid: '#E0F2FE',
    bottom: '#A5B4FC',
    rim: 'rgba(255, 255, 255, 0.88)',
    visorFill: 'rgba(15, 23, 42, 0.28)',
    visorStroke: 'rgba(186, 230, 253, 0.55)',
    eyeColor: '#0F172A',
    catchlight: 'rgba(255, 255, 255, 0.92)',
  },
  {
    id: 'cryo_mint',
    label: 'Cryo Mint',
    swatch: 'linear-gradient(135deg, #99F6E4, #2DD4BF 52%, #0F766E)',
    top: '#99F6E4',
    mid: '#14B8A6',
    bottom: '#115E59',
    rim: 'rgba(204, 251, 241, 0.72)',
    visorFill: 'rgba(7, 25, 28, 0.48)',
    visorStroke: 'rgba(153, 246, 228, 0.4)',
    eyeColor: '#F0FDFA',
    catchlight: 'rgba(94, 234, 212, 0.88)',
  },
  {
    id: 'midnight_velvet',
    label: 'Midnight Velvet',
    swatch: 'linear-gradient(135deg, #1E1B4B, #4338CA 52%, #090A14)',
    top: '#312E81',
    mid: '#1E1B4B',
    bottom: '#090A14',
    rim: 'rgba(165, 180, 252, 0.52)',
    visorFill: 'rgba(5, 7, 18, 0.62)',
    visorStroke: 'rgba(129, 140, 248, 0.38)',
    eyeColor: '#E0E7FF',
    catchlight: 'rgba(165, 180, 252, 0.9)',
  },
  {
    id: 'frost_sapphire',
    label: 'Frost Sapphire',
    swatch: 'linear-gradient(135deg, #60A5FA, #2563EB 52%, #1E3A8A)',
    top: '#93C5FD',
    mid: '#2563EB',
    bottom: '#172554',
    rim: 'rgba(191, 219, 254, 0.76)',
    visorFill: 'rgba(10, 19, 44, 0.5)',
    visorStroke: 'rgba(147, 197, 253, 0.44)',
    eyeColor: '#EFF6FF',
    catchlight: 'rgba(191, 219, 254, 0.92)',
  },
];

export const SPARK_DEFAULT_AVATAR: BotAvatarConfig = {
  shape: 'spark',
  finish: 'gemini_spark',
};

export function normalizeBotFinish(raw?: string): BotFinish {
  if (!raw) return 'gemini_spark';
  if (BOT_FINISHES.some((f) => f.id === raw)) return raw as BotFinish;
  return 'gemini_spark';
}

export function getDefaultAvatarForBot(botId: string, role?: string): BotAvatarConfig {
  const cleanId = (botId || '').trim().toLowerCase();
  if (!cleanId || cleanId === 'direct_model' || cleanId === 'spark' || cleanId === 'auto') {
    return SPARK_DEFAULT_AVATAR;
  }
  if (botId === 'bot_koordinator' || role === 'coordinator') {
    return { shape: 'squircle', finish: 'obsidian_prism' };
  }
  if (botId === 'bot_builder' || role === 'builder') {
    return { shape: 'gem', finish: 'cyber_neon' };
  }
  if (botId === 'bot_reviewer' || role === 'reviewer') {
    return { shape: 'shield', finish: 'cobalt_glass' };
  }
  if (botId === 'bot_researcher' || role === 'researcher') {
    return { shape: 'crystal', finish: 'violet_nebula' };
  }
  if (botId === 'bot_tester' || role === 'tester') {
    return { shape: 'capsule', finish: 'aurora_borealis' };
  }
  if (botId === 'bot_release' || role === 'release') {
    return { shape: 'star', finish: 'gold_aurelia' };
  }
  const safeId = String(botId || 'bot');
  let hash = 0;
  for (let i = 0; i < safeId.length; i++) {
    hash = (Math.imul(hash, 31) + safeId.charCodeAt(i)) >>> 0;
  }
  return {
    shape: BOT_SHAPES[hash % BOT_SHAPES.length].id,
    finish: BOT_FINISHES[(hash >>> 3) % BOT_FINISHES.length].id,
  };
}

function getRobotLedColor(mood: BotMood): string {
  if (mood === 'error') return '#F87171';
  if (mood === 'happy') return '#34D399';
  if (mood === 'waiting') return '#FBBF24';
  if (mood === 'working' || mood === 'thinking' || mood === 'listening') return '#38BDF8';
  if (mood === 'sleeping') return '#64748B';
  return '#93C5FD';
}

function renderShapeAccents(
  shape: BotShape,
  palette: FinishPalette,
  mood: BotMood = 'idle',
  clipId?: string,
) {
  const isLight =
    palette.id === 'ceramic_pearl' ||
    palette.id === 'starlight_pearl' ||
    palette.id.startsWith('mini_');
  const lineStroke = isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.24)';
  const softFill = isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.16)';
  const earTint = isLight ? 'rgba(244, 114, 182, 0.34)' : 'rgba(253, 164, 175, 0.36)';
  const clipUrl = clipId ? `url(#${clipId})` : undefined;

  switch (shape) {
    case 'cat':
      return (
        <g pointerEvents="none" data-accent="cat">
          <path d="M 29 23 L 38 25 L 31 35 Z" fill={earTint} />
          <path d="M 91 23 L 82 25 L 89 35 Z" fill={earTint} />
          <g stroke={lineStroke} strokeWidth="1.25" strokeLinecap="round">
            <line x1="20" y1="59" x2="29" y2="60" />
            <line x1="19" y1="63" x2="29" y2="63" />
            <line x1="21" y1="67" x2="29" y2="66" />
            <line x1="100" y1="59" x2="91" y2="60" />
            <line x1="101" y1="63" x2="91" y2="63" />
            <line x1="99" y1="67" x2="91" y2="66" />
          </g>
        </g>
      );
    case 'fox':
      return (
        <g pointerEvents="none" data-accent="fox">
          <path d="M 26 20 L 40 26 L 28 36 Z" fill={earTint} />
          <path d="M 94 20 L 80 26 L 92 36 Z" fill={earTint} />
          <g clipPath={clipUrl}>
            <path d="M 21 66 Q 34 78 44 82 Q 30 82 21 73 Z" fill={softFill} />
            <path d="M 99 66 Q 86 78 76 82 Q 90 82 99 73 Z" fill={softFill} />
          </g>
          <g stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round">
            <line x1="20" y1="60" x2="28" y2="61" />
            <line x1="20" y1="64" x2="28" y2="64" />
            <line x1="100" y1="60" x2="92" y2="61" />
            <line x1="100" y1="64" x2="92" y2="64" />
          </g>
        </g>
      );
    case 'bunny':
      return (
        <g pointerEvents="none" data-accent="bunny">
          <ellipse cx="42" cy="20" rx="3.1" ry="7.6" transform="rotate(-5 42 20)" fill={earTint} />
          <ellipse cx="78" cy="20" rx="3.1" ry="7.6" transform="rotate(5 78 20)" fill={earTint} />
          <g stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round">
            <line x1="22" y1="61" x2="29" y2="62" />
            <line x1="22" y1="65" x2="29" y2="65" />
            <line x1="98" y1="61" x2="91" y2="62" />
            <line x1="98" y1="65" x2="91" y2="65" />
          </g>
        </g>
      );
    case 'owl':
      return (
        <g pointerEvents="none" data-accent="owl">
          <path d="M 31 35 Q 43 28 56 36" fill="none" stroke={lineStroke} strokeWidth="1.7" strokeLinecap="round" />
          <path d="M 89 35 Q 77 28 64 36" fill="none" stroke={lineStroke} strokeWidth="1.7" strokeLinecap="round" />
          <path d="M 57.2 63.2 L 62.8 63.2 L 60 67.6 Z" fill="#FBBF24" opacity="0.9" />
          <path d="M 46 82 Q 52 86 57 82 M 63 82 Q 68 86 74 82" fill="none" stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round" />
        </g>
      );
    case 'robot': {
      const led = getRobotLedColor(mood);
      return (
        <g pointerEvents="none" data-accent="robot">
          <line x1="60" y1="22" x2="60" y2="12" stroke={palette.rim} strokeWidth="2.1" strokeLinecap="round" />
          <circle cx="60" cy="10.5" r="3.2" fill={led} stroke={palette.rim} strokeWidth="1" />
          <circle cx="59" cy="9.5" r="1" fill="#FFFFFF" opacity="0.85" />
          <rect x="17.5" y="50" width="4.5" height="12" rx="2" fill={softFill} stroke={palette.rim} strokeWidth="1" />
          <rect x="98" y="50" width="4.5" height="12" rx="2" fill={softFill} stroke={palette.rim} strokeWidth="1" />
          <circle cx="19.7" cy="56" r="1.1" fill={led} />
          <circle cx="100.3" cy="56" r="1.1" fill={led} />
        </g>
      );
    }
    case 'crown':
      return (
        <g pointerEvents="none" data-accent="crown">
          <g clipPath={clipUrl}>
            <path d="M 24 46 Q 60 43 96 46" fill="none" stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round" />
          </g>
          <circle cx="25.5" cy="39" r="2.1" fill="#38BDF8" stroke="#FFFFFF" strokeWidth="0.75" />
          <circle cx="60" cy="26.5" r="2.6" fill="#FBBF24" stroke="#FFFFFF" strokeWidth="0.85" />
          <circle cx="94.5" cy="39" r="2.1" fill="#F472B6" stroke="#FFFFFF" strokeWidth="0.75" />
          <circle cx="59.2" cy="25.6" r="0.85" fill="#FFFFFF" opacity="0.9" />
        </g>
      );
    case 'gem':
      return (
        <g pointerEvents="none" data-accent="gem">
          <polygon points="60,15 76,34 60,41 44,34" fill={softFill} />
          <g stroke={lineStroke} strokeWidth="0.95" strokeLinejoin="round">
            <path d="M 60 15 L 44 34 L 23 39 M 60 15 L 76 34 L 97 39 M 44 74 L 60 96 L 76 74" fill="none" />
          </g>
        </g>
      );
    case 'crystal':
      return (
        <g pointerEvents="none" data-accent="crystal">
          <polygon points="60,13 77,36 60,41 43,36" fill={softFill} />
          <g stroke={lineStroke} strokeWidth="0.95" strokeLinejoin="round">
            <path d="M 60 13 L 60 39 M 25 33 L 43 36 L 60 13 M 95 33 L 77 36 L 60 13 M 43 74 L 60 99 L 77 74" fill="none" />
          </g>
        </g>
      );
    case 'prism':
      return (
        <g pointerEvents="none" data-accent="prism">
          <polygon points="60,14 75,41 45,41" fill={softFill} />
          <g stroke={lineStroke} strokeWidth="0.95" strokeLinejoin="round">
            <path d="M 60 14 L 45 41 L 22 45 M 60 14 L 75 41 L 98 45 M 45 73 L 36 95 M 75 73 L 84 95" fill="none" />
          </g>
        </g>
      );
    case 'alien':
      return (
        <g pointerEvents="none" data-accent="alien">
          <path d="M 38 27 Q 60 19 82 27" fill="none" stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round" />
          <circle cx="60" cy="22.5" r="2.7" fill={palette.eyeColor} opacity="0.88" />
          <circle cx="60" cy="22.5" r="4.6" fill="none" stroke={lineStroke} strokeWidth="0.9" />
          <circle cx="32" cy="69" r="1.4" fill={palette.catchlight} opacity="0.7" />
          <circle cx="88" cy="69" r="1.4" fill={palette.catchlight} opacity="0.7" />
        </g>
      );
    case 'spiral':
      return (
        <g pointerEvents="none" data-accent="spiral">
          <path d="M 32 34 A 30 30 0 0 1 82 28" fill="none" stroke={lineStroke} strokeWidth="1.35" strokeLinecap="round" />
          <circle cx="84" cy="29" r="1.8" fill={palette.eyeColor} opacity="0.75" />
        </g>
      );
    case 'shield':
      return (
        <g pointerEvents="none" data-accent="shield">
          <path d="M 34 25 L 60 21 L 86 25" fill="none" stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round" />
          <line x1="60" y1="80" x2="60" y2="92" stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round" />
        </g>
      );
    case 'hexagon':
      return (
        <g pointerEvents="none" data-accent="hexagon">
          <path d="M 41 25 L 79 25 L 95 56 L 79 87 L 41 87 L 25 56 Z" fill="none" stroke={lineStroke} strokeWidth="0.9" />
        </g>
      );
    case 'star':
      return (
        <g pointerEvents="none" data-accent="star">
          <path d="M 60 17 L 60 39 M 60 73 L 60 95" fill="none" stroke={lineStroke} strokeWidth="1" strokeLinecap="round" />
        </g>
      );
    case 'cloud':
      return (
        <g pointerEvents="none" data-accent="cloud">
          <path d="M 46 27 Q 60 20 74 27" fill="none" stroke={lineStroke} strokeWidth="1.25" strokeLinecap="round" />
        </g>
      );
    case 'clover':
      return (
        <g pointerEvents="none" data-accent="clover">
          <path d="M 40 27 Q 48 22 55 29 M 80 27 Q 72 22 65 29" fill="none" stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round" />
        </g>
      );
    case 'aurora_kite':
      return (
        <g pointerEvents="none" data-accent="aurora_kite">
          <path d="M 60 15 L 60 28 M 31 44 L 89 44" fill="none" stroke={lineStroke} strokeWidth="1.15" strokeLinecap="round" />
          <circle cx="60" cy="22" r="2.2" fill={softFill} />
        </g>
      );
    case 'frost_flake':
      return (
        <g pointerEvents="none" data-accent="frost_flake">
          <path d="M 60 17 L 60 27 M 32 30 L 39 36 M 88 30 L 81 36" fill="none" stroke={lineStroke} strokeWidth="1.2" strokeLinecap="round" />
          <circle cx="60" cy="22" r="2" fill={softFill} />
        </g>
      );
    case 'nebula_orb':
      return (
        <g pointerEvents="none" data-accent="nebula_orb">
          <ellipse cx="60" cy="56" rx="44" ry="12" transform="rotate(-14 60 56)" fill="none" stroke={lineStroke} strokeWidth="1.2" />
          <circle cx="96" cy="48" r="2.3" fill={softFill} />
        </g>
      );
    case 'cyber_owl':
      return (
        <g pointerEvents="none" data-accent="cyber_owl">
          <path d="M 27 25 L 40 31 M 93 25 L 80 31 M 55 31 L 60 36 L 65 31" fill="none" stroke={lineStroke} strokeWidth="1.3" strokeLinecap="round" />
        </g>
      );
    case 'mecha_helm':
      return (
        <g pointerEvents="none" data-accent="mecha_helm">
          <path d="M 43 22 L 77 22 M 60 18 L 60 32" fill="none" stroke={lineStroke} strokeWidth="1.4" strokeLinecap="round" />
          <path d="M 24 44 L 24 68 M 96 44 L 96 68" fill="none" stroke={lineStroke} strokeWidth="1.8" strokeLinecap="round" />
        </g>
      );
    case 'lotus_bloom':
      return (
        <g pointerEvents="none" data-accent="lotus_bloom">
          <path d="M 60 17 C 54 24 54 30 60 33 C 66 30 66 24 60 17 Z" fill={softFill} />
          <path d="M 33 33 Q 45 29 53 33 M 87 33 Q 75 29 67 33" fill="none" stroke={lineStroke} strokeWidth="1.1" strokeLinecap="round" />
        </g>
      );
    case 'comet_drop':
      return (
        <g pointerEvents="none" data-accent="comet_drop">
          <path d="M 52 20 Q 60 13 68 20" fill="none" stroke={lineStroke} strokeWidth="1.3" strokeLinecap="round" />
          <circle cx="60" cy="24" r="2.3" fill={softFill} />
        </g>
      );
    case 'citadel_crest':
      return (
        <g pointerEvents="none" data-accent="citadel_crest">
          <path d="M 34 25 L 42 25 M 78 25 L 86 25 M 52 32 L 68 32" fill="none" stroke={lineStroke} strokeWidth="1.5" strokeLinecap="round" />
        </g>
      );
    case 'quantum_ring':
      return (
        <g pointerEvents="none" data-accent="quantum_ring">
          <circle cx="31" cy="30" r="2.1" fill={softFill} />
          <circle cx="89" cy="30" r="2.1" fill={softFill} />
          <path d="M 46 21 L 74 21" fill="none" stroke={lineStroke} strokeWidth="1.35" strokeLinecap="round" />
        </g>
      );
    case 'valkyrie_wing':
      return (
        <g pointerEvents="none" data-accent="valkyrie_wing">
          <path d="M 22 33 L 39 40 M 98 33 L 81 40 M 48 29 L 60 22 L 72 29" fill="none" stroke={lineStroke} strokeWidth="1.3" strokeLinecap="round" />
        </g>
      );
    case 'spark':
      return (
        <g pointerEvents="none" data-accent="spark">
          <path d="M 60 19 L 60 27 M 60 85 L 60 93 M 24 56 L 32 56 M 88 56 L 96 56" fill="none" stroke="rgba(255,255,255,0.65)" strokeWidth="1.35" strokeLinecap="round" />
          <circle cx="88" cy="24" r="2.2" fill="#BAE6FD" opacity="0.88" />
          <circle cx="30" cy="84" r="1.8" fill="#E0E7FF" opacity="0.82" />
        </g>
      );
    case 'mini_bloom':
      return (
        <g pointerEvents="none" data-accent="mini_bloom">
          <circle cx="60" cy="79" r="9.5" fill="rgba(248, 252, 255, 0.82)" stroke={lineStroke} strokeWidth="1.15" />
          <circle cx="60" cy="79" r="6" fill="rgba(15, 23, 42, 0.22)" />
        </g>
      );
    case 'mini_kitty':
      return (
        <g pointerEvents="none" data-accent="mini_kitty">
          <path d="M 30 22 L 35 28 M 90 22 L 85 28" fill="none" stroke={lineStroke} strokeWidth="1.4" strokeLinecap="round" />
          <path d="M 79 18 L 83 8" fill="none" stroke="rgba(255,255,255,0.72)" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="83" cy="7" r="2.1" fill="#FDE68A" />
        </g>
      );
    case 'mini_bubble':
      return (
        <g pointerEvents="none" data-accent="mini_bubble">
          <ellipse cx="42" cy="30" rx="11" ry="4" transform="rotate(-18 42 30)" fill="rgba(255,255,255,0.34)" />
        </g>
      );
    case 'mini_totem':
      return (
        <g pointerEvents="none" data-accent="mini_totem">
          <path d="M 52 21 L 60 10 L 68 21 L 60 31 Z" fill="#6EE7B7" stroke="rgba(255,255,255,0.7)" strokeWidth="1.1" />
          <path d="M 41 92 Q 60 71 79 92 Z" fill="#60A5FA" stroke="rgba(255,255,255,0.65)" strokeWidth="1.1" />
        </g>
      );
    default:
      return (
        <g pointerEvents="none" data-accent={shape}>
          <path d="M 42 25 Q 60 20 78 25" fill="none" stroke={lineStroke} strokeWidth="1.15" strokeLinecap="round" />
        </g>
      );
  }
}

export interface GeminiBot3DProps {
  shape?: BotShape;
  finish?: BotFinish | string;
  mood?: BotMood;
  size?: number;
  interactive?: boolean;
  animateSmall?: boolean;
  turntable?: boolean;
  celebrating?: boolean;
  showFestiveHat?: boolean;
  className?: string;
  label?: string;
  onClick?: () => void;
}

export function eyeGeometry(m: BotFaceMetrics, size: number) {
  const small = Math.max(0, Math.min(1, (64 - size) / 38));
  const width = Math.min(2 * (m.eyeSpacingHalf - 2.1), 2 * (17.6 - m.eyeSpacingHalf),
    (9.45 + 2.8 * small) * m.eyeScale);
  const height = Math.min((15.1 + 1.9 * small) * m.eyeScale,
    (m.mouthOffsetY - 1.75) * 2, (m.browOffsetY + .3) * 2);
  return { width, height };
}

export const GeminiBot3D: React.FC<GeminiBot3DProps> = React.memo(function GeminiBot3D({
  shape = 'spark',
  finish = 'gemini_spark',
  mood = 'idle',
  size = 128,
  interactive = false, animateSmall = false,
  celebrating = false,
  showFestiveHat = true,
  className = '',
  label,
  onClick,
}: GeminiBot3DProps) {
  const pupils = useRef<Array<SVGGElement | null>>([]);
  const brows = useRef<SVGGElement>(null);
  const geometry = eyeGeometry(getBotFaceMetrics(shape), size);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const gradId = `botGrad_${uid}`;
  const specId = `botSpec_${uid}`;
  const clipId = `botClip_${uid}`;
  const glowGradId = `botGlow_${uid}`;
  const subsurfaceId = `botSub_${uid}`;
  const aoId = `botAo_${uid}`;
  const rimBounceId = `botBounce_${uid}`;
  const visorClipId = `botVisorClip_${uid}`;
  const visorGradId = `botVisorGrad_${uid}`;
  const visorSheenId = `botVisorSheen_${uid}`;
  const visorScanId = `botVisorScan_${uid}`;
  const shadowFilterId = `botShadow_${uid}`;
  const santaRedId = `santaRed_${uid}`;
  const santaTrimId = `santaTrim_${uid}`;
  const santaPomId = `santaPom_${uid}`;

  const svgRef = useRef<SVGSVGElement | null>(null);
  const bodyGroupRef = useRef<SVGGElement | null>(null);
  const accentGroupRef = useRef<SVGGElement | null>(null);
  const specularGroupRef = useRef<SVGGElement | null>(null);
  const auraRingRef = useRef<SVGCircleElement | null>(null);
  const auraRingInnerRef = useRef<SVGCircleElement | null>(null);
  const sparklesGroupRef = useRef<SVGGElement | null>(null);
  const shadowRef = useRef<SVGEllipseElement | null>(null);
  const visorGroupRef = useRef<SVGGElement | null>(null);
  const visorScanRef = useRef<SVGRectElement | null>(null);
  const leftEyeGroupRef = useRef<SVGGElement | null>(null);
  const rightEyeGroupRef = useRef<SVGGElement | null>(null);
  const santaPomGroupRef = useRef<SVGGElement | null>(null);
  const thinkingDotRefs = useRef<Array<SVGCircleElement | null>>([]);
  const gradStop1Ref = useRef<SVGStopElement | null>(null);
  const gradStop2Ref = useRef<SVGStopElement | null>(null);
  const gradStop3Ref = useRef<SVGStopElement | null>(null);

  const [tapHappy, setTapHappy] = useState(false);
  const tapTimerRef = useRef<number | null>(null);

  const effectiveMood: BotMood = tapHappy ? 'happy' : mood;
  const moodRef = useRef<BotMood>(effectiveMood);
  moodRef.current = effectiveMood;
  const celebratingRef = useRef<boolean>(celebrating);
  celebratingRef.current = celebrating;
  const prevMoodRef = useRef<BotMood>(effectiveMood);
  const prevCelebratingRef = useRef<boolean>(celebrating);

  const animRef = useRef({
    targetX: 0,
    targetY: 0,
    gazeX: 0,
    gazeY: 0,
    curiosityX: 0,
    curiosityY: 0,
    curiosityTimer: 2.6,
    tiltDeg: 0,
    pomAngle: 0,
    hovering: false,
    hoverScale: 1,
    squashY: 1,
    squashVel: 0,
    jumpY: 0,
    jumpVel: 0,
    blinkTimer: 1.9,
    blinkProgress: 0,
    doubleBlinkPending: false,
    visible: true,
    reducedMotion: false,
  });

  const resolvedFinish = normalizeBotFinish(finish);
  const palette = BOT_FINISHES.find((f) => f.id === resolvedFinish) || BOT_FINISHES[0];
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  const shapeEntry = BOT_SHAPES.find((s) => s.id === shape) || BOT_SHAPES[0];
  const shapePath = shapeEntry.path;
  const isLightFinish =
    palette.id === 'ceramic_pearl' ||
    palette.id === 'starlight_pearl' ||
    palette.id.startsWith('mini_');

  useEffect(() => {
    gradStop1Ref.current?.setAttribute('stop-color', palette.top);
    if (palette.mid) {
      gradStop2Ref.current?.setAttribute('stop-color', palette.mid);
    }
    gradStop3Ref.current?.setAttribute('stop-color', palette.bottom);
  }, [palette]);

  // Trigger a crisp wake-up or celebratory bounce on transitions
  useEffect(() => {
    const st = animRef.current;
    const wokeUp = prevMoodRef.current === 'sleeping' && effectiveMood !== 'sleeping';
    const startedCelebrate = !prevCelebratingRef.current && celebrating;
    prevMoodRef.current = effectiveMood;
    prevCelebratingRef.current = celebrating;
    if ((wokeUp || startedCelebrate) && !st.reducedMotion) {
      st.squashY = 0.83;
      st.squashVel = 0.7;
      st.jumpVel = startedCelebrate ? -28 : -23;
      st.blinkProgress = 1;
    }
  }, [effectiveMood, celebrating]);

  const isGlossyMiniShape = shape === 'spark' || shape.startsWith('mini_');
  const isPastelMiniFinish =
    resolvedFinish.startsWith('mini_') ||
    resolvedFinish === 'gemini_spark' ||
    resolvedFinish === 'ceramic_pearl' ||
    resolvedFinish === 'starlight_pearl';
  const metrics = getBotFaceMetrics(shape);
  const metricsRef = useRef<BotFaceMetrics>(metrics);
  metricsRef.current = metrics;
  const eyeBaseY = metrics.eyeBaseY;
  const leftEyeX = 60 - metrics.eyeSpacingHalf;
  const rightEyeX = 60 + metrics.eyeSpacingHalf;
  const eyeBaseHalfW = geometry.width / 2;
  const visorW = Math.min(
    54,
    Math.max(32, (metrics.eyeSpacingHalf + eyeBaseHalfW + metrics.maxGazeX + 5.6) * 2),
  );
  const visorX = 60 - visorW / 2;
  const visorH = Math.min(
    24,
    Math.max(16.5, 11.2 * metrics.eyeScale + metrics.maxGazeY * 2 + 6.8),
  );
  const visorY = eyeBaseY - visorH / 2;
  const visorRx = visorH / 2;
  const visorScanW = Math.max(12, visorW * 0.34);
  const santaTransform =
    shape === 'bunny'
      ? 'translate(0, 5.5) rotate(-3 60 22) scale(0.84)'
      : shape === 'star' || shape === 'capsule' || shape === 'crystal' || shape === 'gem'
        ? 'translate(0, -1.5) rotate(-4 60 22) scale(0.95)'
        : shape === 'teardrop'
          ? 'translate(0, 0.5) rotate(-4 60 22) scale(0.92)'
          : shape === 'cat' || shape === 'fox' || shape === 'owl' || shape === 'crown'
            ? 'translate(0, 3.5) rotate(-3 60 22) scale(0.90)'
            : shape === 'pebble' || shape === 'robot' || shape === 'shield'
              ? 'translate(0, 2.5) rotate(-3 60 22) scale(0.94)'
              : 'translate(0, 0.5) rotate(-4 60 22) scale(0.96)';

  useEffect(() => () => { if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current); }, []);

  useEffect(() => {
    if (!interactive) return;
    let reset = 0, measured = -Infinity;
    let rect: DOMRect | undefined;
    const settle = () => {
      animRef.current.targetX = animRef.current.targetY = 0;
      measured = -Infinity;
    };
    const onMove = (e: PointerEvent) => {
      const svg = svgRef.current;
      if (!svg) return;
      const m = metricsRef.current;
      if (!animRef.current.visible || animRef.current.reducedMotion) return;
      clearTimeout(reset);
      reset = window.setTimeout(settle, 1400);
      if (!rect || performance.now() - measured > 180) {
        rect = svg.getBoundingClientRect();
        measured = performance.now();
      }
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / 260));
      const dy = Math.max(-1, Math.min(1, (e.clientY - cy) / 220));
      animRef.current.targetX = clampGaze(dx * m.maxGazeX, m.maxGazeX);
      animRef.current.targetY = clampGaze(dy * m.maxGazeY, m.maxGazeY);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('blur', settle);
    document.addEventListener('pointerleave', settle);
    return () => {
      clearTimeout(reset);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('blur', settle);
      document.removeEventListener('pointerleave', settle);
    };
  }, [interactive]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    let rafId = 0;
    let prevMs = performance.now();
    const startMs = prevMs;

    let tick: (nowMs: number) => void = () => {};
    const startLoop = () => {
      if (rafId || document.hidden || !animRef.current.visible || animRef.current.reducedMotion) {
        return;
      }
      prevMs = performance.now();
      rafId = motionFrame(tick);
    };
    const stopLoop = () => {
      if (rafId) {
        cancelMotion(rafId);
        rafId = 0;
      }
    };



    tick = (nowMs: number) => {
      rafId = 0;
      const st = animRef.current;
      if (!st.visible || document.hidden) {
        return;
      }
      const elapsedMs = nowMs - prevMs;
      if (!st.reducedMotion && !interactive && elapsedMs < 36) {
        rafId = motionFrame(tick);
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, elapsedMs / 1000));
      prevMs = nowMs;
      const t = (nowMs - startMs) / 1000;
      const m = moodRef.current;
      const isCelebrating = celebratingRef.current;

      const curPalette = paletteRef.current;
      const curMetrics = metricsRef.current;
      const curLeftEyeX = 60 - curMetrics.eyeSpacingHalf;
      const curRightEyeX = 60 + curMetrics.eyeSpacingHalf;
      const curEyeBaseY = curMetrics.eyeBaseY;
      const curMouthY = curEyeBaseY + curMetrics.mouthOffsetY;

      if (st.reducedMotion) {
        bodyGroupRef.current?.setAttribute('transform', 'translate(0, 0)');
        accentGroupRef.current?.setAttribute('transform', 'translate(0, 0)');
        specularGroupRef.current?.setAttribute('transform', 'translate(0, 0)');
        visorGroupRef.current?.setAttribute('transform', 'translate(0, 0)');
        visorScanRef.current?.setAttribute('opacity', '0');
        shadowRef.current?.setAttribute('rx', '27');
        leftEyeGroupRef.current?.setAttribute('transform', `translate(${curLeftEyeX}, ${curEyeBaseY})`);
        rightEyeGroupRef.current?.setAttribute('transform', `translate(${curRightEyeX}, ${curEyeBaseY})`);
        santaPomGroupRef.current?.setAttribute('transform', 'rotate(0 78 12)');
        sparklesGroupRef.current?.setAttribute('opacity', '0');
        auraRingRef.current?.setAttribute('opacity', '0');
        auraRingInnerRef.current?.setAttribute('opacity', '0');
        for (let i = 0; i < 3; i++) {
          const dot = thinkingDotRefs.current[i];
          if (dot) {
            dot.setAttribute('cy', String(curMouthY));
            dot.setAttribute('opacity', i === 0 ? '1' : i === 1 ? '0.72' : '0.48');
          }
        }
        gradStop1Ref.current?.setAttribute('stop-color', curPalette.top);
        if (curPalette.mid) gradStop2Ref.current?.setAttribute('stop-color', curPalette.mid);
        gradStop3Ref.current?.setAttribute('stop-color', curPalette.bottom);
        pupils.current.forEach(p => p?.removeAttribute('transform'));
        brows.current?.removeAttribute('transform');
        return;
      }

      if (curPalette.animated) {
        const hueShift = (t * 46) % 360;
        if (curPalette.id === 'gemini_rainbow') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 210) % 360}, 90%, 60%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 275) % 360}, 85%, 62%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 335) % 360}, 88%, 58%)`);
        } else if (curPalette.id === 'aurora_borealis') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(172 + Math.sin(t * 1.4) * 26).toFixed(0)}, 86%, 48%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(152 + Math.cos(t * 1.2) * 22).toFixed(0)}, 78%, 42%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(238 + Math.sin(t * 0.9) * 25).toFixed(0)}, 76%, 56%)`);
        } else if (curPalette.id === 'cyber_neon') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(188 + Math.sin(t * 2.1) * 18).toFixed(0)}, 98%, 52%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(264 + Math.sin(t * 1.5) * 14).toFixed(0)}, 82%, 52%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(335 + Math.cos(t * 1.8) * 20).toFixed(0)}, 90%, 56%)`);
        } else if (curPalette.id === 'sunset_coral') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(26 + Math.sin(t * 1.3) * 12).toFixed(0)}, 95%, 60%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(344 + Math.cos(t * 1.1) * 14).toFixed(0)}, 88%, 58%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(276 + Math.sin(t * 0.9) * 16).toFixed(0)}, 76%, 54%)`);
        } else if (curPalette.id === 'violet_nebula') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(262 + Math.sin(t * 1.2) * 16).toFixed(0)}, 88%, 62%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(296 + Math.cos(t * 1.4) * 18).toFixed(0)}, 86%, 60%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(218 + Math.sin(t * 1.0) * 14).toFixed(0)}, 90%, 58%)`);
        } else if (curPalette.id === 'obsidian_prism') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(214 + Math.sin(t * 1.1) * 14).toFixed(0)}, 28%, 26%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(222 + Math.cos(t * 1.3) * 16).toFixed(0)}, 36%, 18%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 195) % 360}, 78%, 28%)`);
        }
      }

      const gxLim = curMetrics.maxGazeX;
      const gyLim = curMetrics.maxGazeY;
      st.targetX = clampGaze(st.targetX, gxLim);
      st.targetY = clampGaze(st.targetY, gyLim);
      st.curiosityTimer -= dt;
      if (st.curiosityTimer <= 0) {
        st.curiosityTimer = 2.6 + Math.random() * 3.2;
        if (Math.random() < 0.35) {
          st.curiosityX = 0;
          st.curiosityY = 0;
        } else {
          st.curiosityX = clampGaze((Math.random() - 0.5) * 2 * gxLim, gxLim);
          st.curiosityY = clampGaze((Math.random() - 0.5) * 2 * gyLim, gyLim);
        }
      }
      st.curiosityX = clampGaze(st.curiosityX, gxLim);
      st.curiosityY = clampGaze(st.curiosityY, gyLim);

      let desiredX = interactive ? st.targetX : st.curiosityX;
      let desiredY = interactive ? st.targetY : st.curiosityY;
      if (m === 'sleeping') {
        desiredX = 0;
        desiredY = Math.min(gyLim, 0.9);
      } else if (m === 'thinking') {
        desiredX = Math.sin(t * 2.4) * gxLim * 0.9;
        desiredY = -gyLim * 0.65 + Math.cos(t * 1.6) * gyLim * 0.3;
      } else if (m === 'working') {
        desiredX = Math.sin(t * 4.4) * gxLim * 0.78;
        desiredY = gyLim * 0.4;
      } else if (m === 'waiting') {
        desiredX = gxLim * 0.72;
        desiredY = -gyLim * 0.35;
      } else if (isCelebrating || m === 'happy') {
        desiredX = Math.sin(t * 3.2) * gxLim * 0.45;
        desiredY = -gyLim * 0.5;
      }
      desiredX = clampGaze(desiredX, gxLim);
      desiredY = clampGaze(desiredY, gyLim);

      const lerp = 1 - Math.exp(-dt * 12);
      st.gazeX = clampGaze(st.gazeX + (desiredX - st.gazeX) * lerp, gxLim);
      st.gazeY = clampGaze(st.gazeY + (desiredY - st.gazeY) * lerp, gyLim);

      const desiredTilt =
        m === 'error'
          ? Math.sin(t * 18) * 3.4
          : m === 'sleeping'
            ? -3.5 + Math.sin(t * 0.9) * 1.8
            : m === 'waiting'
              ? -5.5
              : m === 'working'
                ? Math.sin(t * 2.2) * 2.4 + st.gazeX * 0.85
                : st.gazeX * 1.45;
      st.tiltDeg += (desiredTilt - st.tiltDeg) * lerp;

      const desiredHover = st.hovering ? 1.05 : 1.0;
      st.hoverScale += (desiredHover - st.hoverScale) * lerp;

      // Critically-damped spring for interactive squash-and-bounce
      const kSquash = 190;
      const dSquash = 17;
      const sqAccel = (1 - st.squashY) * kSquash - st.squashVel * dSquash;
      st.squashVel += sqAccel * dt;
      st.squashY += st.squashVel * dt;

      const kJump = 160;
      const dJump = 15;
      const jAccel = (0 - st.jumpY) * kJump - st.jumpVel * dJump;
      st.jumpVel += jAccel * dt;
      st.jumpY += st.jumpVel * dt;

      const pomTargetAngle = Math.max(
        -18,
        Math.min(18, -st.tiltDeg * 1.45 - st.jumpVel * 0.35 + Math.sin(t * 2.6) * 2.8),
      );
      st.pomAngle += (pomTargetAngle - st.pomAngle) * (1 - Math.exp(-dt * 10));
      santaPomGroupRef.current?.setAttribute('transform', `rotate(${st.pomAngle.toFixed(2)} 76 11)`);

      // Natural single + occasional double blink
      st.blinkTimer -= dt;
      if (st.blinkTimer <= 0) {
        st.blinkProgress = 1;
        if (!st.doubleBlinkPending && Math.random() < 0.26) {
          st.doubleBlinkPending = true;
          st.blinkTimer = 0.22;
        } else {
          st.doubleBlinkPending = false;
          st.blinkTimer = 2.4 + Math.random() * 2.9;
        }
      }
      if (st.blinkProgress > 0) {
        st.blinkProgress = Math.max(0, st.blinkProgress - dt * 8.2);
      }
      const blinkWave = Math.sin(st.blinkProgress * Math.PI);
      const blinkScale =
        m === 'sleeping' ? 1 : Math.max(0.08, 1 - blinkWave * 0.92);

      const bobAmp =
        m === 'sleeping'
          ? 1.45
          : isCelebrating || m === 'happy'
            ? 3.8
            : m === 'working'
              ? 2.4
              : 2.3;
      const bobSpeed =
        m === 'sleeping'
          ? 1.15
          : isCelebrating || m === 'happy'
            ? 5.2
            : m === 'working'
              ? 3.8
              : 2.05;
      const bobY = Math.sin(t * bobSpeed) * bobAmp + st.jumpY;

      const breathe = 1 + Math.sin(t * bobSpeed + 0.6) * (m === 'sleeping' ? 0.022 : 0.015);
      const sy = st.squashY * st.hoverScale * breathe;
      const sx = (2 - st.squashY) * st.hoverScale * (2 - breathe);

      bodyGroupRef.current?.setAttribute(
        'transform',
        `translate(60, ${(57 + bobY).toFixed(2)}) rotate(${st.tiltDeg.toFixed(2)}) scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) translate(-60, -57)`,
      );
      accentGroupRef.current?.setAttribute(
        'transform',
        `translate(0, ${(Math.sin(t * 2.8) * 0.7).toFixed(2)}) rotate(${(-st.tiltDeg * 0.35).toFixed(2)} 60 32)`,
      );
      specularGroupRef.current?.setAttribute(
        'transform',
        `translate(${(st.gazeX * 0.7).toFixed(2)}, ${(st.gazeY * 0.4).toFixed(2)})`,
      );
      visorGroupRef.current?.setAttribute(
        'transform',
        `translate(${(st.gazeX * 0.3).toFixed(2)}, ${(st.gazeY * 0.25).toFixed(2)})`,
      );

      if (visorScanRef.current) {
        if (m === 'working' || m === 'thinking') {
          const cycle = (t * (m === 'working' ? 1.25 : 0.75)) % 1;
          const scanX = visorX - visorScanW + cycle * (visorW + visorScanW);
          visorScanRef.current.setAttribute('x', scanX.toFixed(2));
          visorScanRef.current.setAttribute('opacity', m === 'working' ? '0.92' : '0.68');
        } else {
          visorScanRef.current.setAttribute('opacity', '0');
        }
      }

      if (auraRingRef.current) {
        if (isCelebrating) {
          auraRingRef.current.setAttribute(
            'transform',
            `rotate(${((t * 104) % 360).toFixed(1)}, 60, 56)`,
          );
          auraRingRef.current.setAttribute('opacity', '0.92');
        } else if (m === 'thinking') {
          auraRingRef.current.setAttribute(
            'transform',
            `rotate(${((t * 88) % 360).toFixed(1)}, 60, 56)`,
          );
          auraRingRef.current.setAttribute('opacity', '0.78');
        } else if (m === 'working' || m === 'listening') {
          auraRingRef.current.setAttribute(
            'transform',
            `rotate(${((t * 54) % 360).toFixed(1)}, 60, 56)`,
          );
          const pulseOp = (0.48 + 0.34 * Math.sin(t * 5.2)).toFixed(2);
          auraRingRef.current.setAttribute('opacity', pulseOp);
        } else if (m === 'sleeping') {
          auraRingRef.current.setAttribute('opacity', '0.16');
        } else if (curPalette.animated || st.hovering) {
          auraRingRef.current.setAttribute(
            'transform',
            `rotate(${((t * 22) % 360).toFixed(1)}, 60, 56)`,
          );
          auraRingRef.current.setAttribute('opacity', st.hovering ? '0.58' : '0.32');
        } else {
          auraRingRef.current.setAttribute('opacity', '0');
        }
      }

      if (auraRingInnerRef.current) {
        if (isCelebrating || m === 'thinking' || m === 'working') {
          auraRingInnerRef.current.setAttribute(
            'transform',
            `rotate(${((-t * 68) % 360).toFixed(1)}, 60, 56)`,
          );
          auraRingInnerRef.current.setAttribute('opacity', isCelebrating ? '0.72' : '0.48');
        } else {
          auraRingInnerRef.current.setAttribute('opacity', '0');
        }
      }

      if (sparklesGroupRef.current) {
        const showSparkles =
          isCelebrating ||
          m === 'happy' ||
          m === 'working' ||
          m === 'thinking' ||
          curPalette.animated ||
          st.hovering;
        if (showSparkles && m !== 'sleeping') {
          sparklesGroupRef.current.setAttribute(
            'transform',
            `translate(0, ${(Math.sin(t * 3.1) * 2.4).toFixed(2)})`,
          );
          sparklesGroupRef.current.setAttribute(
            'opacity',
            isCelebrating || m === 'happy'
              ? '0.98'
              : m === 'working' || m === 'thinking'
                ? '0.86'
                : st.hovering
                  ? '0.72'
                  : '0.46',
          );
        } else {
          sparklesGroupRef.current.setAttribute('opacity', '0');
        }
      }

      if (shadowRef.current) {
        const srx = Math.max(18, 27 - bobY * 0.65).toFixed(2);
        const sOp = Math.max(0.18, Math.min(0.42, 0.34 - bobY * 0.012)).toFixed(2);
        shadowRef.current.setAttribute('rx', srx);
        shadowRef.current.setAttribute('fill-opacity', sOp);
      }

      const lx = curLeftEyeX, rx = curRightEyeX, ly = curEyeBaseY;
      const rightScale = blinkScale;
      const shift = `translate(${(st.gazeX * .69).toFixed(2)} ${(st.gazeY * .72).toFixed(2)})`;
      pupils.current.forEach(p => p?.setAttribute('transform', shift));
      brows.current?.setAttribute('transform', `translate(0 ${((1 - blinkScale) * .75 + st.gazeY * .18).toFixed(2)})`);
      leftEyeGroupRef.current?.setAttribute(
        'transform',
        `translate(${lx}, ${ly}) scale(1, ${blinkScale.toFixed(3)})`,
      );
      rightEyeGroupRef.current?.setAttribute(
        'transform',
        `translate(${rx}, ${ly}) scale(1, ${rightScale.toFixed(3)})`,
      );

      if (m === 'thinking') {
        for (let i = 0; i < 3; i++) {
          const dot = thinkingDotRefs.current[i];
          if (dot) {
            const phase = t * 5.2 - i * 0.95;
            const dotCy = curMouthY + Math.sin(phase) * 1.25;
            const dotOp = 0.42 + 0.56 * (0.5 + 0.5 * Math.sin(phase));
            dot.setAttribute('cy', dotCy.toFixed(2));
            dot.setAttribute('opacity', dotOp.toFixed(2));
          }
        }
      }

      if (!st.reducedMotion && st.visible && !document.hidden) {
        rafId = motionFrame(tick);
      }
    };

    let active = false;
    const tiny = size <= 44 && !animateSmall && !interactive;
    let hovered = false;
    const refresh = () => {
      const st = animRef.current;
      stopLoop();
      if (!active || (tiny && !hovered) || st.reducedMotion) {
        st.targetX = st.targetY = st.gazeX = st.gazeY = 0;
        const reduced = st.reducedMotion;
        st.reducedMotion = true;
        st.visible = true;
        tick(performance.now());
        st.visible = active;
        st.reducedMotion = reduced;
      } else startLoop();
    };
    const enter = () => { hovered = true; refresh(); };
    const leave = () => { hovered = false; refresh(); };
    if (tiny) {
      svg.addEventListener('pointerenter', enter);
      svg.addEventListener('pointerleave', leave);
    }
    const unwatch = watchMotion(svg, (visible, reduced) => {
      const st = animRef.current;
      active = visible;
      st.visible = visible;
      st.reducedMotion = reduced;
      if (!tiny || hovered || reduced) refresh();
    });
    return () => {
      stopLoop();
      unwatch();
      svg.removeEventListener('pointerenter', enter);
      svg.removeEventListener('pointerleave', leave);
    };
  }, [interactive, animateSmall, size, eyeBaseY, leftEyeX, rightEyeX, visorX, visorW, visorScanW, metrics.maxGazeX, metrics.maxGazeY, metrics.mouthOffsetY]);

  const triggerBounce = () => {
    const st = animRef.current;
    if (!st.reducedMotion) {
      st.squashY = 0.84;
      st.squashVel = 0.6;
      st.jumpVel = -24;
      st.blinkProgress = 1;
      st.doubleBlinkPending = true;
      st.blinkTimer = 0.24;
    }
    if (interactive && !onClick) {
      setTapHappy(true);
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = window.setTimeout(() => setTapHappy(false), 750);
    }
    onClick?.();
  };

  const showDetailedFace = size >= 32;
  const showBlush = size >= 64 && effectiveMood !== 'error';
  const showVisor = size >= 44 && !isGlossyMiniShape && !isPastelMiniFinish && shape !== 'star';

  const renderBrows = () => {
    if (!showDetailedFace) return null;
    const browStroke = isLightFinish ? 'rgba(15, 23, 42, 0.52)' : 'rgba(255, 255, 255, 0.72)';
    const yTop = eyeBaseY - Math.max(metrics.browOffsetY, geometry.height / 2 + 1.9);
    const bw = 4.6 * metrics.eyeScale;
    const lx1 = (leftEyeX - bw).toFixed(2);
    const lx2 = (leftEyeX + bw).toFixed(2);
    const rx1 = (rightEyeX - bw).toFixed(2);
    const rx2 = (rightEyeX + bw).toFixed(2);
    const lMid = leftEyeX.toFixed(2);
    const rMid = rightEyeX.toFixed(2);
    const s = metrics.eyeScale;
    if (effectiveMood === 'working') {
      return (
        <g pointerEvents="none" stroke={browStroke} strokeWidth={1.55 * s} strokeLinecap="round" fill="none">
          <path d={`M ${lx1} ${(yTop - 0.5 * s).toFixed(2)} L ${lx2} ${(yTop + 2.0 * s).toFixed(2)}`} />
          <path d={`M ${rx2} ${(yTop - 0.5 * s).toFixed(2)} L ${rx1} ${(yTop + 2.0 * s).toFixed(2)}`} />
        </g>
      );
    }
    if (effectiveMood === 'thinking') {
      return (
        <g pointerEvents="none" stroke={browStroke} strokeWidth={1.45 * s} strokeLinecap="round" fill="none">
          <path d={`M ${lx1} ${(yTop - 0.6 * s).toFixed(2)} Q ${lMid} ${(yTop - 3.2 * s).toFixed(2)} ${lx2} ${(yTop - 0.3 * s).toFixed(2)}`} />
          <path d={`M ${rx1} ${(yTop + 0.5 * s).toFixed(2)} L ${rx2} ${(yTop + 0.5 * s).toFixed(2)}`} />
        </g>
      );
    }
    if (effectiveMood === 'waiting') {
      return (
        <g pointerEvents="none" stroke={browStroke} strokeWidth={1.45 * s} strokeLinecap="round" fill="none">
          <path d={`M ${lx1} ${(yTop - 0.8 * s).toFixed(2)} Q ${lMid} ${(yTop - 3.4 * s).toFixed(2)} ${lx2} ${(yTop - 0.5 * s).toFixed(2)}`} />
          <path d={`M ${rx1} ${(yTop + 0.9 * s).toFixed(2)} L ${rx2} ${(yTop + 0.9 * s).toFixed(2)}`} />
        </g>
      );
    }
    if (effectiveMood === 'error') {
      return (
        <g pointerEvents="none" stroke="#FCA5A5" strokeWidth={1.55 * s} strokeLinecap="round" fill="none">
          <path d={`M ${lx1} ${(yTop + 1.8 * s).toFixed(2)} L ${lx2} ${(yTop - 0.9 * s).toFixed(2)}`} />
          <path d={`M ${rx2} ${(yTop + 1.8 * s).toFixed(2)} L ${rx1} ${(yTop - 0.9 * s).toFixed(2)}`} />
        </g>
      );
    }
    if (effectiveMood === 'listening') {
      return (
        <g pointerEvents="none" stroke={browStroke} strokeWidth={1.3 * s} strokeLinecap="round" fill="none" opacity="0.82">
          <path d={`M ${lx1} ${yTop.toFixed(2)} Q ${lMid} ${(yTop - 2.4 * s).toFixed(2)} ${lx2} ${yTop.toFixed(2)}`} />
          <path d={`M ${rx1} ${yTop.toFixed(2)} Q ${rMid} ${(yTop - 2.4 * s).toFixed(2)} ${rx2} ${yTop.toFixed(2)}`} />
        </g>
      );
    }
    return null;
  };

  const renderEyeUnit = (side: 'left' | 'right') => {
    const isLeft = side === 'left';
    const s = metrics.eyeScale;

    if (effectiveMood === 'happy') {
      return (
        <path
          d={`M ${(-4.8 * s).toFixed(2)} ${(1.6 * s).toFixed(2)} Q 0 ${(-4.4 * s).toFixed(2)} ${(4.8 * s).toFixed(2)} ${(1.6 * s).toFixed(2)}`}
          fill="none"
          stroke={palette.eyeColor}
          strokeWidth={3.1 * s}
          strokeLinecap="round"
        />
      );
    }

    if (effectiveMood === 'sleeping') {
      return (
        <path
          d={`M ${(-4.6 * s).toFixed(2)} ${(-0.7 * s).toFixed(2)} Q 0 ${(3.8 * s).toFixed(2)} ${(4.6 * s).toFixed(2)} ${(-0.7 * s).toFixed(2)}`}
          fill="none"
          stroke={palette.eyeColor}
          strokeWidth={2.7 * s}
          strokeLinecap="round"
        />
      );
    }

    if (effectiveMood === 'error') {
      return showDetailedFace ? (
        <path
          d={
            isLeft
              ? `M ${(-3.6 * s).toFixed(2)} ${(-3.4 * s).toFixed(2)} L ${(3.0 * s).toFixed(2)} 0 L ${(-3.6 * s).toFixed(2)} ${(3.4 * s).toFixed(2)}`
              : `M ${(3.6 * s).toFixed(2)} ${(-3.4 * s).toFixed(2)} L ${(-3.0 * s).toFixed(2)} 0 L ${(3.6 * s).toFixed(2)} ${(3.4 * s).toFixed(2)}`
          }
          fill="none"
          stroke="#FCA5A5"
          strokeWidth={2.6 * s}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <rect
          x={-3.2 * s}
          y={-5.0 * s}
          width={6.4 * s}
          height={10.0 * s}
          rx={3.2 * s}
          fill={palette.eyeColor}
          transform={`rotate(${isLeft ? -15 : 15})`}
        />
      );
    }

    const eyeW = geometry.width;
    const eyeH = geometry.height * (effectiveMood === 'working' ? .81 :
      effectiveMood === 'thinking' ? .9 : effectiveMood === 'waiting' && !isLeft ? .91 : 1);
    const clip = uid + side;
    return (
      <g transform={`rotate(${effectiveMood === 'working' ? (isLeft ? -3 : 3) : 0})`}>
        <clipPath id={clip}><ellipse rx={eyeW / 2} ry={eyeH / 2} /></clipPath>
        <ellipse rx={eyeW / 2} ry={eyeH / 2} fill={palette.eyeColor} />
        <g clipPath={`url(#${clip})`}>
          <g ref={node => { pupils.current[isLeft ? 0 : 1] = node; }}>
            <ellipse rx={eyeW * .33} ry={eyeH * .345} fill={isLightFinish ? '#243453' : '#080D1B'} />
            <circle cx={-eyeW * .115} cy={-eyeH * .16} r={eyeW * (size < 44 ? .18 : .14)} fill="#fff" />
            {size > 55 && <circle cx={eyeW * .15} cy={eyeH * .15} r={eyeW * .08} fill={palette.catchlight} />}
          </g>
        </g>
      </g>
    );
  };

  const renderEyes = () => (
    <>
      <g ref={leftEyeGroupRef} transform={`translate(${leftEyeX}, ${eyeBaseY})`}>
        {renderEyeUnit('left')}
      </g>
      <g ref={rightEyeGroupRef} transform={`translate(${rightEyeX}, ${eyeBaseY})`}>
        {renderEyeUnit('right')}
      </g>
      <g ref={brows}>{renderBrows()}</g>
    </>
  );

  const renderMouth = () => {
    if (size < 40) return null;
    const mouthY = eyeBaseY + metrics.mouthOffsetY;
    const s = metrics.eyeScale;
    const dotDx = 5.8 * s;
    const dotR = Math.max(1.1, 1.38 * s);
    return (
      <g pointerEvents="none">
        {effectiveMood === 'happy' && (
          <path
            d={`M ${(60 - 5.8 * s).toFixed(2)} ${(mouthY - 1.2 * s).toFixed(2)} Q 60 ${(mouthY + 4.8 * s).toFixed(2)} ${(60 + 5.8 * s).toFixed(2)} ${(mouthY - 1.2 * s).toFixed(2)}`}
            fill="none"
            stroke={palette.eyeColor}
            strokeWidth={2.05 * s}
            strokeLinecap="round"
          />
        )}
        {effectiveMood === 'listening' && (
          <ellipse cx="60" cy={mouthY} rx={2.0 * s} ry={2.35 * s} fill={palette.eyeColor} opacity="0.88" />
        )}
        {effectiveMood === 'thinking' && (
          <g fill={palette.eyeColor} opacity="0.88">
            <circle
              ref={(el) => {
                thinkingDotRefs.current[0] = el;
              }}
              cx={(60 - dotDx).toFixed(2)}
              cy={mouthY}
              r={dotR}
            />
            <circle
              ref={(el) => {
                thinkingDotRefs.current[1] = el;
              }}
              cx="60"
              cy={mouthY}
              r={dotR}
              opacity="0.72"
            />
            <circle
              ref={(el) => {
                thinkingDotRefs.current[2] = el;
              }}
              cx={(60 + dotDx).toFixed(2)}
              cy={mouthY}
              r={dotR}
              opacity="0.48"
            />
          </g>
        )}
        {effectiveMood === 'working' && (
          <path
            d={`M ${(60 - 4.2 * s).toFixed(2)} ${(mouthY - 0.4 * s).toFixed(2)} Q 60 ${(mouthY + 1.5 * s).toFixed(2)} ${(60 + 4.2 * s).toFixed(2)} ${(mouthY - 0.4 * s).toFixed(2)}`}
            fill="none"
            stroke={palette.eyeColor}
            strokeWidth={1.8 * s}
            strokeLinecap="round"
            opacity="0.88"
          />
        )}
        {effectiveMood === 'waiting' && (
          <path
            d={`M ${(60 - 3.8 * s).toFixed(2)} ${(mouthY + 0.4 * s).toFixed(2)} Q 60 ${(mouthY - 1.4 * s).toFixed(2)} ${(60 + 3.8 * s).toFixed(2)} ${(mouthY + 0.4 * s).toFixed(2)}`}
            fill="none"
            stroke={palette.eyeColor}
            strokeWidth={1.8 * s}
            strokeLinecap="round"
            opacity="0.86"
          />
        )}
        {effectiveMood === 'error' && (
          <path
            d={`M ${(60 - 5.2 * s).toFixed(2)} ${(mouthY + 2.0 * s).toFixed(2)} Q 60 ${(mouthY - 2.4 * s).toFixed(2)} ${(60 + 5.2 * s).toFixed(2)} ${(mouthY + 2.0 * s).toFixed(2)}`}
            fill="none"
            stroke="#FCA5A5"
            strokeWidth={1.95 * s}
            strokeLinecap="round"
          />
        )}
        {effectiveMood === 'sleeping' && (
          <path
            d={`M ${(60 - 2.8 * s).toFixed(2)} ${(mouthY - 0.3 * s).toFixed(2)} Q 60 ${(mouthY + 1.8 * s).toFixed(2)} ${(60 + 2.8 * s).toFixed(2)} ${(mouthY - 0.3 * s).toFixed(2)}`}
            fill="none"
            stroke={palette.eyeColor}
            strokeWidth={1.65 * s}
            strokeLinecap="round"
            opacity="0.8"
          />
        )}
      </g>
    );
  };

  const svgElement = (
    <svg
      ref={svgRef}
      data-testid="gemini-bot-3d"
      data-engine="svg-2d"
      data-shape={shape}
      data-finish={resolvedFinish}
      data-mood={effectiveMood}
      data-celebrating={celebrating ? 'true' : 'false'}
      shapeRendering="geometricPrecision"
      width={size}
      height={size}
      viewBox="-6 -14 132 136"
      className={className}
      role={onClick ? undefined : 'img'}
      aria-label={onClick ? undefined : label || `Gemini bot (${shapeEntry.label})`}
      onPointerEnter={() => {
        animRef.current.hovering = interactive || Boolean(onClick);
      }}
      onPointerLeave={() => {
        animRef.current.hovering = false;
      }}
      onClick={interactive && !onClick ? triggerBounce : undefined}
      style={{
        display: 'block',
        flexShrink: 0,
        overflow: 'visible',
        userSelect: 'none',
        cursor: interactive || onClick ? 'pointer' : 'default',
      }}
    >
      <defs>
        <linearGradient id={gradId} x1="12%" y1="8%" x2="88%" y2="95%">
          <stop ref={gradStop1Ref} offset="0%" stopColor={palette.top} />
          {palette.mid && <stop ref={gradStop2Ref} offset="52%" stopColor={palette.mid} />}
          <stop ref={gradStop3Ref} offset="100%" stopColor={palette.bottom} />
        </linearGradient>
        <linearGradient id={glowGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={palette.cycleHues?.[0] || '#38BDF8'} />
          <stop offset="50%" stopColor={palette.cycleHues?.[1] || '#A855F7'} />
          <stop offset="100%" stopColor={palette.cycleHues?.[2] || '#EC4899'} />
        </linearGradient>
        <radialGradient id={subsurfaceId} cx="46%" cy="38%" r="56%">
          <stop offset="0%" stopColor={isLightFinish ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.24)'} />
          <stop offset="55%" stopColor="rgba(255,255,255,0.06)" />
          <stop offset="100%" stopColor="rgba(255,255,255,0)" />
        </radialGradient>
        <linearGradient id={specId} x1="8%" y1="4%" x2="72%" y2="75%">
          <stop offset="0%" stopColor="rgba(255,255,255,0.44)" />
          <stop offset="48%" stopColor="rgba(255,255,255,0.08)" />
          <stop offset="100%" stopColor="rgba(255,255,255,0)" />
        </linearGradient>
        <linearGradient id={aoId} x1="20%" y1="18%" x2="94%" y2="96%">
          <stop offset="35%" stopColor="rgba(2, 6, 23, 0)" />
          <stop offset="100%" stopColor={isLightFinish ? 'rgba(15, 23, 42, 0.14)' : 'rgba(2, 6, 23, 0.36)'} />
        </linearGradient>
        <radialGradient id={rimBounceId} cx="75%" cy="86%" r="50%">
          <stop offset="0%" stopColor={isLightFinish ? 'rgba(255,255,255,0.46)' : 'rgba(255,255,255,0.24)'} />
          <stop offset="55%" stopColor="rgba(255,255,255,0.06)" />
          <stop offset="100%" stopColor="rgba(255,255,255,0)" />
        </radialGradient>
        <linearGradient id={visorGradId} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor={palette.visorFill} />
          <stop offset="100%" stopColor={isLightFinish ? 'rgba(15, 23, 42, 0.16)' : 'rgba(2, 6, 18, 0.68)'} />
        </linearGradient>
        <linearGradient id={visorSheenId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="rgba(255, 255, 255, 0.18)" />
          <stop offset="65%" stopColor="rgba(255, 255, 255, 0.03)" />
          <stop offset="100%" stopColor="rgba(255, 255, 255, 0)" />
        </linearGradient>
        <linearGradient id={visorScanId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="rgba(96, 165, 250, 0)" />
          <stop offset="50%" stopColor="rgba(147, 197, 253, 0.36)" />
          <stop offset="100%" stopColor="rgba(96, 165, 250, 0)" />
        </linearGradient>
        <linearGradient id={santaRedId} x1="18%" y1="6%" x2="86%" y2="94%">
          <stop offset="0%" stopColor="#FB7185" />
          <stop offset="38%" stopColor="#DC2626" />
          <stop offset="78%" stopColor="#991B1B" />
          <stop offset="100%" stopColor="#7F1D1D" />
        </linearGradient>
        <linearGradient id={santaTrimId} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="58%" stopColor="#F1F5F9" />
          <stop offset="100%" stopColor="#CBD5E1" />
        </linearGradient>
        <radialGradient id={santaPomId} cx="35%" cy="32%" r="65%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="65%" stopColor="#F0F9FF" />
          <stop offset="100%" stopColor="#CBD5E1" />
        </radialGradient>
        <clipPath id={clipId}>
          <path d={shapePath} />
        </clipPath>
        <clipPath id={visorClipId}>
          <rect x={visorX} y={visorY} width={visorW} height={visorH} rx={visorRx} />
        </clipPath>
        {size > 56 && (
          <filter id={shadowFilterId} x="-18%" y="-18%" width="136%" height="142%">
            <feDropShadow dx="0" dy="3.5" stdDeviation="2.8" floodColor="#020617" floodOpacity="0.34" />
          </filter>
        )}
      </defs>

      <ellipse
        ref={shadowRef}
        cx="60"
        cy="108"
        rx="27"
        ry="4.2"
        fill="#000000"
        fillOpacity="0.34"
      />

      <circle
        ref={auraRingRef}
        cx="60"
        cy="56"
        r={47}
        fill="none"
        stroke={palette.animated ? `url(#${glowGradId})` : 'rgba(242, 242, 244, 0.55)'}
        strokeWidth="1.65"
        strokeDasharray={effectiveMood === 'thinking' ? '8 6' : '12 5'}
        opacity="0"
        pointerEvents="none"
      />
      <circle
        ref={auraRingInnerRef}
        cx="60"
        cy="56"
        r={44}
        fill="none"
        stroke={palette.cycleHues?.[0] || '#38BDF8'}
        strokeWidth="0.95"
        strokeDasharray="3 6"
        opacity="0"
        pointerEvents="none"
      />

      <g ref={sparklesGroupRef} opacity={celebrating ? '0.98' : '0'} pointerEvents="none">
        <circle cx="22" cy="25" r="2.1" fill={palette.cycleHues?.[0] || '#60A5FA'} />
        <circle cx="98" cy="28" r="1.9" fill={palette.cycleHues?.[1] || '#C084FC'} />
        <circle cx="23" cy="80" r="1.6" fill={palette.cycleHues?.[0] || '#38BDF8'} />
        <path
          d="M95 79 L96.6 75 L98.2 79 L100 80.6 L98.2 82.2 L96.6 86.2 L95 82.2 L91 80.6 Z"
          fill={palette.cycleHues?.[2] || '#F472B6'}
        />
      </g>

      {celebrating && size >= 48 && (
        <g className="bot-celebrate-burst" pointerEvents="none">
          <path d="M27 19 L28.4 15.5 L29.8 19 L33 20.4 L29.8 21.8 L28.4 25 L27 21.8 L23.5 20.4 Z" fill="#FDE047" />
          <path d="M91 18 L92.4 14.5 L93.8 18 L97 19.4 L93.8 20.8 L92.4 24 L91 20.8 L87.5 19.4 Z" fill="#34D399" />
          <circle cx="21" cy="48" r="1.9" fill="#60A5FA" />
          <circle cx="99" cy="49" r="1.9" fill="#F472B6" />
          <circle cx="34" cy="92" r="1.7" fill="#A78BFA" />
          <circle cx="88" cy="91" r="1.7" fill="#FBBF24" />
        </g>
      )}

      {effectiveMood === 'sleeping' && showDetailedFace && (
        <g className="bot-sleep-z-glyphs" pointerEvents="none">
          <path
            className="bot-sleep-z-1"
            d="M 83 31 L 89 31 L 83 37 L 89 37"
            fill="none"
            stroke="#93C5FD"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className="bot-sleep-z-2"
            d="M 91 19 L 98.5 19 L 91 27.5 L 98.5 27.5"
            fill="none"
            stroke="#BAE6FD"
            strokeWidth="2.0"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      )}

      <g ref={bodyGroupRef} filter={size > 56 ? `url(#${shadowFilterId})` : undefined}>
        <path d={shapePath} fill={`url(#${gradId})`} />

        {/* 4-layer depth stack clipped to silhouette */}
        <g clipPath={`url(#${clipId})`} pointerEvents="none">
          {/* Layer 1: Radial core subsurface glow */}
          <path d={shapePath} fill={`url(#${subsurfaceId})`} />

          {/* Layer 2: Dynamic curved top-left specular crescent */}
          <g ref={specularGroupRef}>
            <path
              d="M 18 52 C 18 22 44 12 82 18 C 56 20 32 32 25 58 Z"
              fill={`url(#${specId})`}
            />
            <ellipse
              cx="42"
              cy="26"
              rx="14"
              ry="4.6"
              transform="rotate(-18 42 26)"
              fill="rgba(255, 255, 255, 0.22)"
            />
          </g>

          {/* Layer 3: Bottom-right ambient occlusion + rim bounce light */}
          <path d={shapePath} fill={`url(#${aoId})`} />
          <ellipse cx="68" cy="86" rx="34" ry="18" fill={`url(#${rimBounceId})`} />

          {/* Layer 4 (inner part): Crisp 1.2px inner rim highlight */}
          <path
            d={shapePath}
            fill="none"
            stroke={isLightFinish ? 'rgba(255, 255, 255, 0.72)' : 'rgba(255, 255, 255, 0.34)'}
            strokeWidth="2.4"
            strokeLinejoin="round"
          />
        </g>

        {/* Layer 4 (outer part): Crisp 1.75px outer rim */}
        <path
          d={shapePath}
          fill="none"
          stroke={effectiveMood === 'error' ? 'rgba(248, 113, 113, 0.92)' : palette.rim}
          strokeWidth={effectiveMood === 'error' ? 2.3 : 1.75}
          strokeLinejoin="round"
        />

        {size >= 48 && (
          <g ref={accentGroupRef} pointerEvents="none">
            {renderShapeAccents(shape, palette, effectiveMood, clipId)}
          </g>
        )}

        <g clipPath={`url(#${clipId})`}>
          {showVisor && (
            <g ref={visorGroupRef} pointerEvents="none">
              <rect
                x={visorX}
                y={visorY}
                width={visorW}
                height={visorH}
                rx={visorRx}
                fill={`url(#${visorGradId})`}
              />
              <g clipPath={`url(#${visorClipId})`}>
                <polygon
                  points={`${visorX - 2},${visorY} ${visorX + visorW * 0.48},${visorY} ${visorX + visorW * 0.22},${visorY + visorH} ${visorX - 6},${visorY + visorH}`}
                  fill={`url(#${visorSheenId})`}
                />
                <rect
                  ref={visorScanRef}
                  x={visorX}
                  y={visorY}
                  width={visorScanW}
                  height={visorH}
                  fill={`url(#${visorScanId})`}
                  opacity="0"
                />
                <path
                  d={`M ${visorX + 4} ${visorY + 1.4} L ${visorX + visorW - 4} ${visorY + 1.4}`}
                  stroke="rgba(255, 255, 255, 0.22)"
                  strokeWidth="0.9"
                  strokeLinecap="round"
                />
              </g>
              <rect
                x={visorX}
                y={visorY}
                width={visorW}
                height={visorH}
                rx={visorRx}
                fill="none"
                stroke={palette.visorStroke}
                strokeWidth="1.15"
              />
            </g>
          )}

          {showBlush && (
            <g pointerEvents="none" opacity={effectiveMood === 'happy' || effectiveMood === 'sleeping' ? 0.48 : 0.24}>
              <ellipse
                cx={60 - metrics.blushOffsetX}
                cy={eyeBaseY + metrics.blushOffsetY}
                rx={4.2 * metrics.eyeScale}
                ry={2.0 * metrics.eyeScale}
                fill="#FB7185"
              />
              <ellipse
                cx={60 + metrics.blushOffsetX}
                cy={eyeBaseY + metrics.blushOffsetY}
                rx={4.2 * metrics.eyeScale}
                ry={2.0 * metrics.eyeScale}
                fill="#FB7185"
              />
            </g>
          )}

          {renderEyes()}
          {renderMouth()}
        </g>

        {/* Tailored Curved Plush Velvet Santa Hat */}
        {showFestiveHat !== false && (
          <g
            className="bot-santa-hat"
            data-testid="bot-santa-hat"
            pointerEvents="none"
            transform={santaTransform}
          >
            {size < 40 ? (
              <>
                <path
                  d="M 42 20 C 44 8 56 1 68 3 C 75 4 81 9 82 15 C 77 12 72 12 69 16 C 72 17.5 75 19 78 20 Z"
                  fill={`url(#${santaRedId})`}
                />
                <path
                  d="M 40 20 Q 60 15.5 80 20 C 82 20.5 82 24.5 79 25 Q 60 21 41 25 C 38 24.5 38 20.5 40 20 Z"
                  fill={`url(#${santaTrimId})`}
                />
                <circle cx="82" cy="14.5" r="4.6" fill={`url(#${santaPomId})`} />
              </>
            ) : (
              <>
                <path
                  d="M 40 24 Q 60 19.5 80 24"
                  fill="none"
                  stroke="rgba(2, 6, 23, 0.34)"
                  strokeWidth="3.8"
                  strokeLinecap="round"
                />
                <path
                  d="M 41 20 C 42 5 55 -4 70 -1 C 78 1 84 8 83 14.5 C 77 10.5 71 10.5 68 15 C 72 16.5 76 18 79 20 Z"
                  fill={`url(#${santaRedId})`}
                  stroke="rgba(127, 29, 29, 0.56)"
                  strokeWidth="1.05"
                  strokeLinejoin="round"
                />
                <path
                  d="M 65 9 C 69 7 74 9 77 13"
                  fill="none"
                  stroke="rgba(69, 10, 10, 0.42)"
                  strokeWidth="2.1"
                  strokeLinecap="round"
                />
                <path
                  d="M 46 15 C 49 5 59 -1 70 2"
                  fill="none"
                  stroke="rgba(254, 205, 211, 0.62)"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
                <path
                  d="M 40 20 Q 60 14.8 80 20 C 83.2 20.8 83 25.4 79.2 25.8 Q 60 21 40.8 25.8 C 37 25.4 36.8 20.8 40 20 Z"
                  fill={`url(#${santaTrimId})`}
                  stroke="rgba(226, 232, 240, 0.78)"
                  strokeWidth="0.9"
                  strokeLinejoin="round"
                />
                <path
                  d="M 44 19.2 Q 60 16.4 76 19.2"
                  fill="none"
                  stroke="rgba(255, 255, 255, 0.94)"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                />
                <g ref={santaPomGroupRef}>
                  <circle
                    cx="82.5"
                    cy="14.5"
                    r="5.1"
                    fill={`url(#${santaPomId})`}
                    stroke="rgba(226, 232, 240, 0.85)"
                    strokeWidth="0.85"
                  />
                  <circle cx="80.9" cy="12.7" r="1.65" fill="rgba(255, 255, 255, 0.94)" />
                </g>
              </>
            )}
          </g>
        )}
      </g>
    </svg>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={triggerBounce}
        aria-label={label || 'Gemini bot'}
        style={{
          background: 'transparent',
          border: 'none',
          padding: 0,
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {svgElement}
      </button>
    );
  }

  return svgElement;
});

export const GeminiBotAvatar = GeminiBot3D;
