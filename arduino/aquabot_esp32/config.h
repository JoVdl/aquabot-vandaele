#pragma once

// ── WiFi (hotspot 4G) ─────────────────────────────────────────────────
#define WIFI_SSID     "MonHotspot4G"
#define WIFI_PASSWORD "motdepasse"

// ── Firebase ──────────────────────────────────────────────────────────
#define FIREBASE_API_KEY  "AIzaSyAjPotBmK9IQ-HDoqwI0BoYggZrKsxHRxY"
#define FIREBASE_PROJECT  "aquabot-vandaele"

// Identifiant fixe du robot (un seul robot existe) — NE PAS mettre l'ID d'un étang ici.
// Commandes et télémétrie sont rangées sous cet identifiant constant côté Firestore ; l'étang
// visé est transmis dans le contenu de chaque commande et suivi dynamiquement (voir
// currentPondId dans aquabot_esp32.ino). Doit rester identique à ROBOT_ID dans js/app.js.
#define ROBOT_ID  "robot1"

// ── Géolocalisation WiFi de secours (quand le GPS n'a pas de fix) ──────
// Mozilla Location Service : scanne les bornes WiFi alentour et estime une position à partir
// de leur base (crowdsourcée, gratuite, sans carte bancaire). "test" est la clé publique de
// démonstration de Mozilla — explicitement prévue pour ce genre d'usage personnel/petit volume
// (limitée en débit, jamais destinée à de la production). Precision très variable selon la
// zone (peut échouer en zone rurale peu cartographiée) — toujours affichée comme
// "approximative" côté app, jamais confondue avec un vrai fix GPS.
#define MLS_API_KEY "test"

// ── NTRIP Centipède (corrections RTK via internet) ────────────────────
#define NTRIP_HOST        "caster.centipede.fr"
#define NTRIP_PORT        2101
#define NTRIP_MOUNTPOINT  "NEAREST"        // sélection auto de la base la plus proche
#define NTRIP_USER        "centipede"
#define NTRIP_PASS        "centipede"
// Base64("centipede:centipede") — ne pas modifier
#define NTRIP_AUTH_B64    "Y2VudGlwZWRlOmNlbnRpcGVkZQ=="

// ── Broches propulseurs BTS7960 ────────────────────────────────────────
// Version 1 du robot : 2 vrais moteurs de bateau 12V, en différentiel gauche/droite (comme un
// char ou un bateau à 2 moteurs) — plus de montage en X à 4 propulseurs. On réutilise les 2
// premières broches de l'ancien tableau à 4 (celles de l'époque des treuils, jamais changées
// depuis), donc AR-G/AR-D (indices 2/3) restent câblées mais inutilisées pour l'instant — on
// pourra les réactiver si on repasse à 4 propulseurs plus tard.
// RPWM = poussée avant, LPWM = poussée arrière
const uint8_t MOTOR_RPWM[4] = { 25, 32, 16, 18 };  // [0]=GAUCHE, [1]=DROITE
const uint8_t MOTOR_LPWM[4] = { 26, 33, 17, 19 };
const uint8_t MOTOR_EN[4]   = { 27, 15,  5, 23 };

// ── Pompe (relais SSR 230V) ───────────────────────────────────────────
#define PUMP_PIN  4        // HIGH = pompe ON, LOW = pompe OFF
#define PUMP_ACTIVE_HIGH true

// ── Malaxeur 230V (en entrée de pompe) ─────────────────────────────────
// Relais déjà prévu/câblé (sortie 230V existante) — ne tourne que quand la pompe est au fond
// en train de pomper (STATE_PUMPING), à l'arrêt dès que le robot remonte (même entre deux
// mini-cycles d'une même case) pour qu'il ne reste pas à chauffer pour rien, voir robotTick().
// Broche réutilisée parmi celles libérées par le passage à 2 propulseurs (ancien EN du 3ème
// propulseur, AR-G) — à réaffecter si les 4 propulseurs sont un jour remis en service.
#define MIXER_PIN  5
#define MIXER_ACTIVE_HIGH true

// ── 5ème moteur : descente/remontée pompe (BTS7960) ───────────────────
// ⚠ Broches à confirmer selon câblage réel
#define PUMP_MOTOR_RPWM  13   // descente (RPWM → lâcher cable portique)
#define PUMP_MOTOR_LPWM  12   // remontée (LPWM → enrouler cable portique)
#define PUMP_MOTOR_EN    14

// Capteur de courant (GPIO 34 = entrée ADC uniquement, 0–4095 sur ESP32)
#define PUMP_CURRENT_PIN         34
#define PUMP_USE_CURRENT_SENSING true   // false = uniquement time-based
#define PUMP_I_THRESHOLD_DESCENT  800   // ADC raw → fond détecté (descente)
#define PUMP_I_THRESHOLD_ASCENT   900   // ADC raw → haut détecté (remontée)

// PWM rampe pompe 8 bits (0–255), calqué sur ancien code 10-bit /4
#define PUMP_PWM_START    75    // démarrage doux (≈ 300/1023*255)
#define PUMP_PWM_DESCENT 150    // max descente   (≈ 600/1023*255)
#define PUMP_PWM_ASCENT  255    // max remontée   (pleine puissance)
#define PUMP_PWM_STEP      2    // incrément par tick (≈ 10/1023*255, mode normal)

// ── 6ème moteur : sonde bathymétrique (BTS7960) ───────────────────────
// Même principe que le moteur de descente pompe : portail 12V + crémaillère verticale,
// mais actionneur dédié séparé (plaque 10×10cm en bout de tige, pour relever la profondeur
// d'eau et de vase case par case, indépendamment du cycle de pompage — voir bathyTick()).
// EN relié en direct au 12V (pont/jumper sur le module BTS7960, pas de broche ESP32 dédiée) —
// libère une broche sur un ESP32 déjà chargé en GPIO ; la plupart des modules BTS7960 le
// permettent. RPWM/LPWM sur des broches de boot (0) : sans composant externe qui tire cette
// broche au niveau bas au démarrage, ça ne pose pas de problème en pratique.
#define BATHY_MOTOR_RPWM  2
#define BATHY_MOTOR_LPWM  0

// Capteur de courant dédié (broche ADC entrée seule, 35 — libre, contrairement à 32/33/34
// déjà utilisées par les propulseurs et la pompe)
#define BATHY_CURRENT_PIN  35

// Deux seuils pendant la descente (contrairement à la pompe qui n'en a qu'un, "fond") :
// la plaque rencontre d'abord une résistance modérée en entrant dans la vase (interface
// eau/vase), puis un courant maximal en touchant le fond dur.
#define BATHY_I_THRESHOLD_MUD     600   // ADC raw → interface eau/vase détectée
#define BATHY_I_THRESHOLD_BOTTOM  950   // ADC raw → fond dur détecté

// PWM rampe sonde bathymétrique (mêmes valeurs que la rampe pompe, mécanisme identique)
#define BATHY_PWM_START    75
#define BATHY_PWM_DESCENT 150
#define BATHY_PWM_ASCENT  255
#define BATHY_PWM_STEP      2

// ── GPS ZED-F9P (I2C) ─────────────────────────────────────────────────
#define GPS_SDA  21
#define GPS_SCL  22
#define GPS_FREQ  5        // Hz — fréquence de mise à jour position

// ── Niveau d'eau par altitude GPS RTK ─────────────────────────────────
// Le robot flotte : l'altitude de son antenne suit la surface de l'eau. En RTK fixé, elle est
// précise à 2-3 cm et sert de repère fixe pour que les profondeurs (pompe, sonde) ne dépendent
// plus du niveau d'eau, qui baisse/remonte pendant les travaux (voir updateWaterLevel()).
#define WATER_LEVEL_MAX_VACC      0.05f    // m — précision verticale minimale exigée
#define WATER_LEVEL_FILTER_TAU_S  20.0f    // s — lissage des vagues et du roulis
#define WATER_LEVEL_STALE_MS      15000UL  // ms — au-delà, niveau trop ancien pour géoréférencer un relevé
#define WATER_LEVEL_HOLD_MS       1800000UL // ms — durée pendant laquelle la pompe garde le dernier niveau connu (perte du fix RTK)
#define WATER_LEVEL_MAX_SHIFT     1.5f     // m — variation au-delà de laquelle la correction est jugée aberrante et ignorée
#define DEFAULT_ANTENNA_HEIGHT    0.9f     // m — antenne au-dessus de l'eau (mât ≈0,7 m + pont), réglable dans l'app

// Profondeur maximale de sécurité de la pompe (m sous la surface) — à ajuster à la course réelle
#define PUMP_MAX_DEPTH  6.0f

// ── Boussole électronique (magnétomètre I2C MMC5603) ──────────────────
// Partage le même bus I2C que le GPS. Donne le cap du robot à l'arrêt ou à
// faible vitesse, quand le cap GPS (course over ground) n'est pas fiable.
// Adresse par défaut de la puce MMC5603 (bibliothèque Adafruit_MMC56x3) — ne pas confondre
// avec 0x0D, l'adresse du QMC5883L initialement visé ici (puce différente, protocole différent).
#define COMPASS_I2C_ADDR      0x30
#define COMPASS_DECLINATION   0.0f   // déclinaison magnétique locale, degrés
#define COMPASS_GPS_SPEED_MIN 0.3f   // m/s — au-dessus, on peut recouper avec le cap GPS

// ── Paramètres de contrôle ────────────────────────────────────────────
// Pilotage différentiel (2 moteurs) : le robot pivote vers la cible (KP_TURN) tout en avançant
// d'autant moins vite qu'il est mal orienté (voir controlThrusters()) — contrairement à
// l'ancien montage en X, pas de translation latérale pure, il faut pivoter pour se décaler.
#define ARRIVAL_THRESHOLD   0.15f  // m — distance pour considérer la case atteinte
#define KP_THRUST           120.0f // gain proportionnel avance (PWM par mètre d'erreur)
#define KP_TURN              2.0f  // gain proportionnel de virage (PWM par degré de cap d'erreur)
                                    // — à ajuster à l'essai : trop fort = oscille/zigzague,
                                    // trop faible = met du temps à se réaligner
#define MIN_PWM             55     // PWM minimum pour démarrer les propulseurs
#define MAX_PWM             200    // PWM maximum

// ── Timings ───────────────────────────────────────────────────────────
#define TELEMETRY_INTERVAL_MS   500   // envoi télémétrie vers Firebase
#define COMMAND_POLL_MS         500   // lecture commandes depuis Firebase
#define NTRIP_RECONNECT_MS    10000   // délai avant tentative reconnexion NTRIP
