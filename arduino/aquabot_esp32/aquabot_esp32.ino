/*
 * AquaBot Vandaele — Sketch ESP32
 * Contrôle robot curage autonome par propulsion (moteurs + GPS + boussole)
 *
 * Matériel :
 *   - ESP32 (cerveau principal)
 *   - ZED-F9P GPS RTK (I2C) + antenne GNSS multi-bande — sert aussi de repère d'altitude : le
 *     robot flottant, l'altitude RTK donne le niveau d'eau, ce qui rend les profondeurs de la
 *     pompe et de la sonde indépendantes des variations du niveau pendant les travaux
 *   - Magnétomètre I2C MMC5603 (boussole électronique, cap du robot)
 *   - 2× BTS7960 (drivers propulseurs, 2 vrais moteurs de bateau 12V, pilotage différentiel
 *     gauche/droite — v1 du robot, plus de montage en X à 4 propulseurs)
 *   - 1× BTS7960 (moteur descente/remontée pompe)
 *   - 1× BTS7960 (moteur sonde bathymétrique — même mécanisme, actionneur séparé)
 *   - Capteur courant (GPIO 34) pour détection fond/haut pompe
 *   - Capteur courant (GPIO 35) pour détection interface vase / fond dur sonde bathymétrique
 *   - Relais SSR 230V (pompe)
 *   - Relais 230V (malaxeur en entrée de pompe — actif uniquement pendant le pompage)
 *   - Hotspot 4G (WiFi vers Firebase + Centipède NTRIP)
 *   - Écran OLED I2C 128×64 (SSD1306, adresse 0x3C) — état en direct, optionnel : si absent
 *     ou non détecté au démarrage, le sketch continue sans lui (voir oledSetup())
 *
 * Librairies requises (Gestionnaire de bibliothèques Arduino) :
 *   - SparkFun u-blox GNSS v3 (installe bien "v3" par SparkFun Electronics — le fichier
 *     d'en-tête s'appelle SparkFun_u-blox_GNSS_v3.h, pas "...Arduino_Library.h" comme
 *     l'ancienne génération de cette bibliothèque)
 *   - Adafruit MMC56x3 (+ sa dépendance Adafruit Unified Sensor)
 *   - ArduinoJson (v6)
 *   - Adafruit SSD1306 + Adafruit GFX Library (écran OLED)
 *   - WiFi, HTTPClient, WiFiClientSecure (inclus ESP32 Arduino Core)
 */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <SparkFun_u-blox_GNSS_v3.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_MMC56x3.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <Wire.h>
#include <Preferences.h>
#include <math.h>
#include <vector>
#include "config.h"

// ── GPS ───────────────────────────────────────────────────────────────
SFE_UBLOX_GNSS gps;

// ── Boussole ──────────────────────────────────────────────────────────
Adafruit_MMC5603 compass = Adafruit_MMC5603(12345);

// ── Écran OLED (état en direct) ─────────────────────────────────────────
// Partage le bus I2C du GPS/boussole. Adresse 0x3C la plus courante pour un
// module SSD1306 128x64 — si ton module répond à une autre adresse (0x3D
// sur certains modèles), change-la ci-dessous.
#define OLED_I2C_ADDR 0x3C
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
bool   oledOk           = false;
String currentPondId    = "-";  // étang visé par la dernière commande reçue (voir pollCommands)
String currentPondName  = "-";  // nom lisible du même étang, pour l'écran (voir pollCommands)
bool   gpsDetected      = false; // vrai si gps.begin() a réussi (au démarrage ou à une relance, voir gpsWatchdog)

// ── Surveillance de la liaison GPS ────────────────────────────────────
// Le ZED-F9P envoie une position (UBX-NAV-PVT) plusieurs fois par seconde, même sans fix.
// Si plus rien n'arrive pendant GPS_SILENT_MS, la liaison I2C est bloquée : on relance le GPS,
// en alternant lecture automatique et interrogation explicite (voir gpsWatchdog).
// Défini ici et pas dans config.h : ce fichier est recopié seul, config.h reste celui du PC.
#ifndef GPS_SILENT_MS
#define GPS_SILENT_MS 20000UL
#endif
unsigned long lastPvtMs       = 0;     // dernière position reçue du GPS (0 = jamais)
unsigned long gpsPvtCount     = 0;     // nombre de positions reçues depuis le démarrage
unsigned long lastGpsReinitMs = 0;
int           gpsReinits      = 0;
bool          gpsPolling      = false; // vrai = interrogation explicite au lieu du PVT automatique

// ── NTRIP ─────────────────────────────────────────────────────────────
WiFiClient ntripClient;
bool       ntripConnected    = false;
unsigned long ntripLastTry   = 0;
unsigned long ntripRetryDelay = NTRIP_RECONNECT_MS;
unsigned long ntripLastDataMs = 0;
unsigned long ntripLastGgaMs  = 0;
unsigned long ntripLastLogMs  = 0;
uint32_t      ntripBytesSinceLog = 0;
String        ntripMount      = "";   // point de montage utilisé (choisi automatiquement en mode AUTO)
float         ntripBaseKm     = 0;    // distance à cette base (mode AUTO ; 0 = inconnue)
int           ntripBasesNearby = 0;   // bases à moins de NTRIP_MAX_BASE_KM (mode AUTO)
bool          ntripWaitFixLogged = false;

// ── Structure 2D ─────────────────────────────────────────────────────
struct Vec2 { float x, y; };
float dist2D(Vec2 a, Vec2 b) {
  float dx = b.x - a.x, dy = b.y - a.y;
  return sqrtf(dx*dx + dy*dy);
}

// ── État robot ────────────────────────────────────────────────────────
enum RobotState {
  STATE_IDLE,
  STATE_MOVING,
  STATE_DESCENDING,
  STATE_PUMPING,
  STATE_ASCENDING,
  STATE_PAUSED,
  STATE_DONE,
  STATE_ERROR,
  STATE_MANUAL  // pilotage manuel direct (tests) — voir pollCommands()/robotTick()
};

RobotState robotState    = STATE_IDLE;
RobotState stateBeforePause = STATE_IDLE;

// ── Mode manuel (tests) ─────────────────────────────────────────────────
// Dernière consigne manuelle reçue, appliquée directement par robotTick() en STATE_MANUAL —
// sans passer par la machine à états autonome (pas de GPS/cible, juste ce qu'on demande).
int    manualLeft = 0, manualRight = 0;        // -255..255, repris tels quels sur les moteurs
bool   manualPumpOn = false, manualMixerOn = false;
String manualLiftCmd      = "stop";            // "descend" / "ascend" / "stop" — levage pompe
String manualBathyLiftCmd = "stop";            // idem levage sonde bathymétrique
unsigned long lastManualCmdMs = 0;
#define MANUAL_TIMEOUT_MS 2000  // coupure de sécurité si plus aucune commande fraîche n'arrive
                                // (ex. coupure réseau) — tout s'arrête plutôt que de continuer
                                // indéfiniment sur la dernière consigne reçue

// ── État sonde bathymétrique — exclusif du curage (voir bathyTick) ────
// Ne tourne que si robotState == STATE_IDLE, et un START de curage est refusé tant que
// bathyState != BATHY_IDLE : les deux partagent targetPos/currentPos/controlThrusters()
// sans jamais s'exécuter en même temps.
enum BathyState {
  BATHY_IDLE,
  BATHY_MOVING,
  BATHY_DESCENDING,
  BATHY_ASCENDING,
  BATHY_DONE
};
BathyState bathyState = BATHY_IDLE;
std::vector<Vec2> bathyPath;
int   bathyCurrentIdx   = 0;
float bathyDepth        = 0;
bool  bathyMudFound      = false;
float bathyWaterDepth    = 0;   // relevé en cours — profondeur d'eau (jusqu'à l'interface vase)
float bathyMudDepth      = 0;   // relevé en cours — épaisseur de vase (interface → fond dur)
float bathyBottomAlt     = 0;   // relevé en cours — altitude du fond dur, si niveau d'eau connu
bool  bathyHasAlt        = false;
float p_bathyDescentSpeed = 0.05f;
float p_bathyAscentSpeed  = 0.08f;

// ── Position & navigation ─────────────────────────────────────────────
double originLat = 0, originLng = 0;
bool   originLoaded = false;

Vec2  currentPos   = {0, 0};
Vec2  targetPos    = {0, 0};

std::vector<Vec2> plannedPath;
int  currentCellIdx = 0;

// ── GPS ───────────────────────────────────────────────────────────────
double gpsLat      = 0, gpsLng = 0;
float  gpsAccuracy = 99.0f;
float  gpsSpeed    = 0;    // m/s (ground speed)
float  gpsHeading  = 0;    // degrés, cap GPS (course over ground)
int    fixType     = 0;
int    carrierType = 0;   // 0=no RTK, 1=float, 2=fixed
bool   gpsValid    = false;
float  gpsAltMSL   = 0;     // m — altitude de l'antenne (niveau moyen de la mer)
float  gpsVAcc     = 99.0f; // m — précision verticale estimée par le récepteur
int    gpsSIV      = 0;     // nombre de satellites utilisés

// ── Niveau d'eau (voir updateWaterLevel) ──────────────────────────────
float p_antennaHeight      = DEFAULT_ANTENNA_HEIGHT;

// ── Tuyau d'évacuation : orientation du robot ─────────────────────────
// Ancre du tuyau sur la berge (lat/lng), sortie du tuyau sur le robot (° depuis l'avant, sens
// horaire, 180 = arrière) et rotation max tolérée : envoyés par l'app avec chaque commande.
// Voir hoseSteer() — même logique que dans js/app.js.
double hoseAnchorLat = 0, hoseAnchorLng = 0;
bool   hoseAnchorSet = false;
float  p_hoseOutletAngle = 180.0f;
float  p_hoseTwistMax    = 120.0f;
#define HOSE_REVERSE_PENALTY_DEG 60.0f
#define HOSE_REVERSE_FACTOR      1.0f   // poussée en marche arrière (relative), à ajuster aux essais
struct HoseNav {
  float twist;         // rotation cumulée robot / ligne du tuyau (°), sans retour à 0 après un tour
  float prevE;
  bool  havePrev;
  bool  haveMode;
  bool  reverse;       // marche arrière choisie pour la cible en cours
  float desiredTwist;
  int   targetKey;
};
HoseNav hoseNav = { 0, 0, false, false, false, 0, -1 };
bool hoseAlarm = false;               // rotation du tuyau dépassée sans pouvoir la corriger (voir controlThrusters)
unsigned long hoseAlarmGraceUntil = 0;

// ── Disposition des moteurs ───────────────────────────────────────────
// Réglée dans l'app (modèle 3D, onglet Robot) et envoyée avec chaque commande ("x,y,angle;..."
// en cm, cm, degrés). Repère robot : x vers la droite, y vers l'avant ; angle = sens dans lequel
// le moteur pousse le robot en marche avant (0 avant, 90 droite, 180 arrière, 270 gauche). Le
// pilotage s'en déduit (voir computeMotorModel / allocateThrust) — même logique que js/app.js.
struct MotorDef { float x, y, angle; };
MotorDef motorLayout[2] = { { -1.0f, -0.72f, 0.0f }, { 1.0f, -0.72f, 0.0f } }; // différentiel par défaut
float motorCols[2][3];          // [droite, avant, couple horaire] par moteur, pour une commande unitaire
bool  propTranslation = false;  // true : avance ET va sur le côté sans pivoter (avant/arrière + latéral)
float p_motorMaxPct   = 60.0f;  // % du PWM max (ponts en H justes pour des moteurs de barque ~35 A)
float motorPwmNow[2]  = { 0, 0 };
float motorThrust[4] = {0, 0, 0, 0}; // [0]/[1] = moteurs 1/2 (-255..255, pour la télémétrie) — [2]/[3] inutilisés
unsigned long lastMotorApplyMs = 0;
#define MOTOR_RAMP_PWM_PER_S 300.0f  // montée/descente progressive : jamais d'à-coup ni d'inversion brutale
Preferences motorPrefs;
float waterSurfaceAlt      = 0;   // m — altitude filtrée de la surface de l'eau
bool  waterLevelEverValid  = false;
unsigned long lastWaterLevelMs = 0;

// ── Cibles de pompage par case (voir fetchCellTargets) ────────────────
// Profondeurs sous la surface de l'eau AU NIVEAU DE RÉFÉRENCE cellTargetsWaterAltRef, calculées
// par l'app à partir de la bathymétrie et du mode de curage (même logique que la simulation).
std::vector<float>   cellFullDepth;     // fond de curage visé
std::vector<float>   cellPartialDepth;  // remontée entre mini-cycles (dessus de la vase)
std::vector<uint8_t> cellCorrectable;   // 1 = issue d'altitudes → corrigible du niveau d'eau
float  cellTargetsWaterAltRef = 0;
bool   cellTargetsHaveRef     = false;
String pendingTargetsJob      = "";
int    targetsFetchAttempts   = 0;
#define TARGETS_FETCH_MAX_ATTEMPTS 5


// ── Boussole ──────────────────────────────────────────────────────────
float currentHeading = 0;  // degrés, 0 = Nord — cap courant du robot
bool  compassReady   = false;

// ── Pompe / mini-cycles ───────────────────────────────────────────────
float pumpDepth      = 0;
float pumpTimer      = 0;
int   miniCyclesDone = 0;
bool  pumpFullAscent = false;

// ── Énergie / volume — même modèle de puissance que la simulation JS
// (js/app.js: POWER_SPECS/computeInstantPowerBreakdown), pour que l'onglet Énergie affiche
// des valeurs cohérentes que le robot tourne en simulation ou en réel. Ce ne sont pas des
// mesures de courant réelles (sauf le capteur ADC sur le moteur de pompe, utilisé uniquement
// pour la détection fond/haut) — juste une estimation par modèle, comme côté app.
#define POWER_THRUSTER_MAX_W  55.0f
#define POWER_PUMP_W        1800.0f
#define POWER_WINCH_W         80.0f
#define POWER_BATHY_W         80.0f
#define POWER_ELECTRONICS_W    8.0f
float energyWh      = 0;   // cumul depuis le démarrage du robot (persistant tant qu'il reste allumé)
float volumePumped   = 0;   // litres cumulés depuis le démarrage
float p_pumpFlow     = 500.0f; // L/min, reçu depuis l'app (voir pollCommands)

// ── Moteur descente pompe (5ème moteur, BTS7960) ──────────────────────
// API LEDC par broche (ledcAttach/ledcWrite(pin,...), cœur ESP32 Arduino 3.0+) : plus
// besoin de numéro de canal, chaque broche PWM est adressée directement par son numéro.
int   pumpMotorPwm   = 0;   // PWM courant (rampe progressive)

// ── Moteur sonde bathymétrique (6ème moteur, BTS7960)
int   bathyMotorPwm  = 0;   // PWM courant (rampe progressive)

// ── Paramètres reçus depuis l'app ─────────────────────────────────────
float p_pumpTime         = 30.0f;
float p_waterDepth       = 2.0f;
float p_mudDepth         = 0.3f;
float p_pumpDescentSpeed = 0.05f;
float p_pumpAscentSpeed  = 0.08f;
int   p_miniCycles       = 3;

// ── Timing ────────────────────────────────────────────────────────────
unsigned long lastTelemetry   = 0;
unsigned long lastCommandPoll = 0;
unsigned long lastTick        = 0;
unsigned long lastOledRefresh = 0;
#define OLED_REFRESH_MS 300

// ─────────────────────────────────────────────────────────────────────
// CONVERSION COORDONNÉES
// ─────────────────────────────────────────────────────────────────────
Vec2 gpsToLocal(double lat, double lng) {
  return {
    (float)((lng - originLng) * cos(originLat * M_PI / 180.0) * 111320.0),
    (float)((lat - originLat) * 110540.0)
  };
}

// ─────────────────────────────────────────────────────────────────────
// MOTEURS
// ─────────────────────────────────────────────────────────────────────
void motorSetup() {
  // RPWM/LPWM initialisés sur les 4 emplacements même si seuls [0]/[1] (gauche/droite) sont
  // utilisés pour l'instant — sans danger (sorties inutilisées simplement mises à 0), et ça
  // garde la réactivation d'un montage à 4 propulseurs triviale plus tard si besoin.
  // EN en revanche seulement pour [0]/[1] : MOTOR_EN[2] (GPIO5) sert maintenant de MIXER_PIN
  // (voir config.h) — le piloter ici comme une broche d'activation moteur serait trompeur et
  // lui imposerait un état HIGH transitoire au démarrage avant que mixerOff() ne le reprenne.
  for (int i = 0; i < 4; i++) {
    ledcAttach(MOTOR_RPWM[i], 5000, 8);
    ledcAttach(MOTOR_LPWM[i], 5000, 8);
    ledcWrite(MOTOR_RPWM[i], 0);
    ledcWrite(MOTOR_LPWM[i], 0);
  }
  for (int i = 0; i < 2; i++) {
    pinMode(MOTOR_EN[i], OUTPUT);
    digitalWrite(MOTOR_EN[i], HIGH);
  }
  // 5ème moteur : descente/remontée pompe
  ledcAttach(PUMP_MOTOR_RPWM, 5000, 8);
  ledcAttach(PUMP_MOTOR_LPWM, 5000, 8);
  pinMode(PUMP_MOTOR_EN, OUTPUT);
  digitalWrite(PUMP_MOTOR_EN, HIGH);
  ledcWrite(PUMP_MOTOR_RPWM, 0);
  ledcWrite(PUMP_MOTOR_LPWM, 0);

  // 6ème moteur : sonde bathymétrique — EN relié en direct au 12V (pas de broche ESP32),
  // voir config.h
  ledcAttach(BATHY_MOTOR_RPWM, 5000, 8);
  ledcAttach(BATHY_MOTOR_LPWM, 5000, 8);
  ledcWrite(BATHY_MOTOR_RPWM, 0);
  ledcWrite(BATHY_MOTOR_LPWM, 0);

  // Capteurs courant (ADC)
  pinMode(PUMP_CURRENT_PIN, INPUT);
  pinMode(BATHY_CURRENT_PIN, INPUT);

  pinMode(PUMP_PIN, OUTPUT);
  digitalWrite(PUMP_PIN, LOW);

  pinMode(MIXER_PIN, OUTPUT);
  digitalWrite(MIXER_PIN, LOW);
}

// Pousse le propulseur i vers l'avant (poussée positive)
void motorForward(int i, int pwm) {
  ledcWrite(MOTOR_RPWM[i], constrain(pwm, 0, 255));
  ledcWrite(MOTOR_LPWM[i], 0);
}

// Pousse le propulseur i vers l'arrière (poussée négative)
void motorReverse(int i, int pwm) {
  ledcWrite(MOTOR_RPWM[i], 0);
  ledcWrite(MOTOR_LPWM[i], constrain(pwm, 0, 255));
}

void motorStop(int i) {
  ledcWrite(MOTOR_RPWM[i], 0);
  ledcWrite(MOTOR_LPWM[i], 0);
}

void stopAllMotors() {
  for (int i = 0; i < 2; i++) { motorStop(i); motorPwmNow[i] = 0; motorThrust[i] = 0; } // arrêt immédiat, sans rampe
  pumpMotorStop();
  bathyMotorStop();
}

void pumpOn()  { digitalWrite(PUMP_PIN, PUMP_ACTIVE_HIGH ? HIGH : LOW); }
void pumpOff() { digitalWrite(PUMP_PIN, PUMP_ACTIVE_HIGH ? LOW : HIGH); }

// Malaxeur en entrée de pompe — uniquement pendant STATE_PUMPING (robot au fond), voir robotTick()
bool mixerActive = false; // suivi pour la télémétrie (voir sendTelemetry())
void mixerOn()  { mixerActive = true;  digitalWrite(MIXER_PIN, MIXER_ACTIVE_HIGH ? HIGH : LOW); }
void mixerOff() { mixerActive = false; digitalWrite(MIXER_PIN, MIXER_ACTIVE_HIGH ? LOW : HIGH); }

// ── Moteur descente/remontée pompe ────────────────────────────────────
// Rampe progressive : pumpMotorPwm monte de PUMP_PWM_START vers targetPwm
// par pas de PUMP_PWM_STEP à chaque appel. Protège les réducteurs portail.

void pumpMotorDescend(int targetPwm) {
  if (pumpMotorPwm < PUMP_PWM_START) pumpMotorPwm = PUMP_PWM_START;
  else pumpMotorPwm = min(pumpMotorPwm + PUMP_PWM_STEP, targetPwm);
  ledcWrite(PUMP_MOTOR_RPWM, pumpMotorPwm);
  ledcWrite(PUMP_MOTOR_LPWM, 0);
}

void pumpMotorAscend(int targetPwm) {
  if (pumpMotorPwm < PUMP_PWM_START) pumpMotorPwm = PUMP_PWM_START;
  else pumpMotorPwm = min(pumpMotorPwm + PUMP_PWM_STEP, targetPwm);
  ledcWrite(PUMP_MOTOR_RPWM, 0);
  ledcWrite(PUMP_MOTOR_LPWM, pumpMotorPwm);
}

void pumpMotorStop() {
  pumpMotorPwm = 0;
  ledcWrite(PUMP_MOTOR_RPWM, 0);
  ledcWrite(PUMP_MOTOR_LPWM, 0);
}

// Lecture courant : moyenne 4 échantillons pour lisser le bruit ADC
int readPumpCurrent() {
  int sum = 0;
  for (int i = 0; i < 4; i++) sum += analogRead(PUMP_CURRENT_PIN);
  return sum / 4;
}

// ── Moteur sonde bathymétrique — même principe de rampe que le moteur de pompe ────────────
void bathyMotorDescend(int targetPwm) {
  if (bathyMotorPwm < BATHY_PWM_START) bathyMotorPwm = BATHY_PWM_START;
  else bathyMotorPwm = min(bathyMotorPwm + BATHY_PWM_STEP, targetPwm);
  ledcWrite(BATHY_MOTOR_RPWM, bathyMotorPwm);
  ledcWrite(BATHY_MOTOR_LPWM, 0);
}
void bathyMotorAscend(int targetPwm) {
  if (bathyMotorPwm < BATHY_PWM_START) bathyMotorPwm = BATHY_PWM_START;
  else bathyMotorPwm = min(bathyMotorPwm + BATHY_PWM_STEP, targetPwm);
  ledcWrite(BATHY_MOTOR_RPWM, 0);
  ledcWrite(BATHY_MOTOR_LPWM, bathyMotorPwm);
}
void bathyMotorStop() {
  bathyMotorPwm = 0;
  ledcWrite(BATHY_MOTOR_RPWM, 0);
  ledcWrite(BATHY_MOTOR_LPWM, 0);
}
int readBathyCurrent() {
  int sum = 0;
  for (int i = 0; i < 4; i++) sum += analogRead(BATHY_CURRENT_PIN);
  return sum / 4;
}

// ─────────────────────────────────────────────────────────────────────
// BOUSSOLE — cap du robot (magnétomètre I2C + repli cap GPS)
// ─────────────────────────────────────────────────────────────────────
void compassSetup() {
  // Double vérification : une poignée de main I2C directe (comme pour le GPS, pour un vrai
  // diagnostic voir sendTelemetry) ET le retour de begin() de la bibliothèque elle-même, qui
  // pour le MMC5603 (contrairement à l'ancienne QMC5883LCompass) vérifie réellement la puce.
  Wire.beginTransmission(COMPASS_I2C_ADDR);
  bool i2cResponds = (Wire.endTransmission() == 0);
  bool beginOk = compass.begin(COMPASS_I2C_ADDR, &Wire);
  compassReady = i2cResponds && beginOk;
}

// Boussole branchée après le démarrage : on la cherche toutes les 10 s tant qu'elle n'est pas
// prête. La bibliothèque n'est initialisée que si la puce répond déjà sur le bus.
void compassRetry() {
  static unsigned long lastTry = 0;
  if (compassReady || millis() - lastTry < 10000UL) return;
  lastTry = millis();
  Wire.beginTransmission(COMPASS_I2C_ADDR);
  if (Wire.endTransmission() != 0) return;
  compassSetup();
  Serial.println(compassReady ? "[BOUSSOLE] MMC5603 branchée et prête"
                               : "[BOUSSOLE] MMC5603 répond mais ne démarre pas");
}

// ── Étalonnage de la boussole ─────────────────────────────────────────
// Le métal proche (ESP32, batterie, vis, moteurs) ajoute un champ fixe qui décale le cercle des
// mesures : sans correction, certaines directions ne sont jamais atteintes (le cap « revient en
// arrière »). Pendant l'étalonnage, on fait faire 2 tours lents à plat ; on retient les extrêmes
// en X et Y, dont on tire le décalage (fer dur) et une mise à l'échelle par axe (fer doux
// simplifié). Résultat gardé dans la mémoire de l'ESP32 (Preferences), donc conservé à
// l'extinction. Commandes : compass_cal_start / compass_cal_stop / compass_invert.
#define COMPASS_CAL_SECTORS   12        // secteurs de 30° à couvrir pendant les tours
#define COMPASS_CAL_MIN_MS    15000UL   // durée minimale
#define COMPASS_CAL_MAX_MS    90000UL   // abandon au-delà
#define COMPASS_CAL_MIN_SPAN  10.0f     // µT — écart min/max minimal par axe (sinon pas tourné)
enum CompassCalState { CAL_IDLE, CAL_RUNNING, CAL_DONE, CAL_FAILED };
CompassCalState compassCalState = CAL_IDLE;
unsigned long compassCalStartMs = 0;
float calMinX, calMaxX, calMinY, calMaxY;
uint16_t calSectors = 0;
bool  compassCalibrated = false;
bool  compassInverted   = false;
float compassOffX = 0, compassOffY = 0, compassSclX = 1, compassSclY = 1;
float compassFieldUT = 0;   // intensité horizontale mesurée (≈ 20 µT attendus en France)
Preferences compassPrefs;

void compassLoadCalibration() {
  compassPrefs.begin("compass", true);
  compassCalibrated = compassPrefs.getBool("ok", false);
  compassInverted   = compassPrefs.getBool("inv", false);
  compassOffX = compassPrefs.getFloat("offX", 0);
  compassOffY = compassPrefs.getFloat("offY", 0);
  compassSclX = compassPrefs.getFloat("sclX", 1);
  compassSclY = compassPrefs.getFloat("sclY", 1);
  compassPrefs.end();
  Serial.println(String("[BOUSSOLE] Étalonnage ") + (compassCalibrated ? "chargé" : "absent — à faire depuis l'appli")
                 + (compassInverted ? ", sens inversé" : ""));
}

void compassSaveCalibration() {
  compassPrefs.begin("compass", false);
  compassPrefs.putBool("ok", compassCalibrated);
  compassPrefs.putBool("inv", compassInverted);
  compassPrefs.putFloat("offX", compassOffX);
  compassPrefs.putFloat("offY", compassOffY);
  compassPrefs.putFloat("sclX", compassSclX);
  compassPrefs.putFloat("sclY", compassSclY);
  compassPrefs.end();
}

void compassCalStart() {
  compassCalState   = CAL_RUNNING;
  compassCalStartMs = millis();
  calMinX = calMinY =  1e9;
  calMaxX = calMaxY = -1e9;
  calSectors = 0;
  Serial.println("[BOUSSOLE] Étalonnage démarré — faire 2 tours lents, à plat");
}

int compassCalCoveragePct() {
  int n = 0;
  for (int i = 0; i < COMPASS_CAL_SECTORS; i++) if (calSectors & (1 << i)) n++;
  return n * 100 / COMPASS_CAL_SECTORS;
}

void compassCalFinish() {
  float spanX = calMaxX - calMinX, spanY = calMaxY - calMinY;
  if (compassCalCoveragePct() < 80 || spanX < COMPASS_CAL_MIN_SPAN || spanY < COMPASS_CAL_MIN_SPAN) {
    compassCalState = CAL_FAILED;
    Serial.println("[BOUSSOLE] Étalonnage raté — tour incomplet (" + String(compassCalCoveragePct()) + " %)");
    return;
  }
  compassOffX = (calMaxX + calMinX) / 2;
  compassOffY = (calMaxY + calMinY) / 2;
  float avg = (spanX + spanY) / 2;
  compassSclX = avg / spanX;
  compassSclY = avg / spanY;
  compassCalibrated = true;
  compassCalState = CAL_DONE;
  compassSaveCalibration();
  Serial.println("[BOUSSOLE] Étalonnage OK — décalage X " + String(compassOffX, 1) + " µT, Y " + String(compassOffY, 1)
                 + " µT ; échelle X " + String(compassSclX, 2) + ", Y " + String(compassSclY, 2));
}

void compassCalUpdate(float x, float y) {
  calMinX = min(calMinX, x); calMaxX = max(calMaxX, x);
  calMinY = min(calMinY, y); calMaxY = max(calMaxY, y);
  // Secteur couvert, autour du centre estimé jusqu'ici (s'affine au fil du tour)
  if (calMaxX - calMinX > 2 && calMaxY - calMinY > 2) {
    float a = atan2f(y - (calMaxY + calMinY) / 2, x - (calMaxX + calMinX) / 2) * 180.0f / PI + 180.0f;
    int sector = constrain((int)(a / (360.0f / COMPASS_CAL_SECTORS)), 0, COMPASS_CAL_SECTORS - 1);
    calSectors |= (1 << sector);
  }
  unsigned long el = millis() - compassCalStartMs;
  if (el >= COMPASS_CAL_MIN_MS && compassCalCoveragePct() >= 100) compassCalFinish();
  else if (el >= COMPASS_CAL_MAX_MS) compassCalFinish();
}

void readCompass() {
  // Sans boussole détectée au démarrage, la bibliothèque n'est pas initialisée : la lire quand
  // même provoquait un plantage (LoadProhibited) dès le premier tour de boucle.
  if (!compassReady) {
    if (gpsValid && gpsSpeed > COMPASS_GPS_SPEED_MIN) currentHeading = gpsHeading;
    return;
  }
  sensors_event_t event;
  compass.getEvent(&event);
  float mx = event.magnetic.x, my = event.magnetic.y;
  if (compassCalState == CAL_RUNNING) compassCalUpdate(mx, my);
  if (compassCalibrated) {
    mx = (mx - compassOffX) * compassSclX;
    my = (my - compassOffY) * compassSclY;
  }
  if (compassInverted) my = -my;
  compassFieldUT = sqrtf(mx * mx + my * my);
  float heading = atan2f(my, mx) * 180.0f / PI + COMPASS_DECLINATION;
  // Recoupement : au-dessus d'une vitesse suffisante, le cap GPS (déplacement
  // réel) est plus fiable que la boussole (bruit magnétique, métal embarqué).
  // Jamais pendant l'étalonnage : on veut voir ce que mesure la boussole elle-même.
  if (compassCalState != CAL_RUNNING && gpsValid && gpsSpeed > COMPASS_GPS_SPEED_MIN) heading = gpsHeading;
  while (heading < 0)    heading += 360;
  while (heading >= 360) heading -= 360;
  currentHeading = heading;
}

// ─────────────────────────────────────────────────────────────────────
// CONTRÔLE DE POSITION — 2 MOTEURS EN DIFFÉRENTIEL (GPS + boussole)
//
// Version 1 du robot : 2 vrais moteurs de bateau 12V (gauche/droite, voir MOTOR_RPWM/LPWM dans
// config.h), pas 4 propulseurs en X comme avant. Principe du pilotage différentiel (comme un
// char ou un bateau à 2 moteurs) : on pivote en faisant tourner les 2 moteurs en sens contraire
// (KP_TURN), on avance en les faisant tourner ensemble (KP_THRUST) — la poussée avant est
// réduite proportionnellement au cosinus de l'erreur de cap, pour que le robot priorise le
// pivotement quand il est mal orienté plutôt que d'avancer de travers. Contrairement à l'ancien
// montage en X, pas de translation latérale pure : pour se décaler sur le côté, le robot doit
// d'abord pivoter vers la cible.
// ─────────────────────────────────────────────────────────────────────

// Moindres carrés : commandes des 2 moteurs qui approchent au mieux l'effort w = [droite, avant, couple].
void solveThrust(const float w[3], float u[2]) {
  const float* c0 = motorCols[0]; const float* c1 = motorCols[1];
  float a = c0[0]*c0[0] + c0[1]*c0[1] + c0[2]*c0[2] + 1e-6f;
  float b = c0[0]*c1[0] + c0[1]*c1[1] + c0[2]*c1[2];
  float d = c1[0]*c1[0] + c1[1]*c1[1] + c1[2]*c1[2] + 1e-6f;
  float r0 = c0[0]*w[0] + c0[1]*w[1] + c0[2]*w[2];
  float r1 = c1[0]*w[0] + c1[1]*w[1] + c1[2]*w[2];
  float det = a * d - b * b;
  u[0] = (d * r0 - b * r1) / det;
  u[1] = (a * r1 - b * r0) / det;
}
// Qualité (0..1) avec laquelle la disposition produit l'effort unitaire w.
float thrustCapability(float wx, float wy, float wt) {
  float w[3] = { wx, wy, wt }, u[2];
  solveThrust(w, u);
  float e = 0;
  for (int k = 0; k < 3; k++) { float r = motorCols[0][k] * u[0] + motorCols[1][k] * u[1] - w[k]; e += r * r; }
  return max(0.0f, 1.0f - sqrtf(e));
}
void computeMotorModel() {
  for (int i = 0; i < 2; i++) {
    float a = motorLayout[i].angle * PI / 180.0f, dx = sinf(a), dy = cosf(a);
    motorCols[i][0] = dx;
    motorCols[i][1] = dy;
    motorCols[i][2] = motorLayout[i].y * dx - motorLayout[i].x * dy;
  }
  propTranslation = thrustCapability(0, 1, 0) > 0.7f && thrustCapability(1, 0, 0) > 0.7f;
}
// Commandes moteurs (-1..1) pour l'effort w, le plus sollicité des deux à `effort` (0..1).
void allocateThrust(const float w[3], float effort, float u[2]) {
  solveThrust(w, u);
  float m = max(fabsf(u[0]), fabsf(u[1]));
  if (m < 1e-6f || effort <= 0) { u[0] = u[1] = 0; return; }
  float k = min(1.0f, effort) / m;
  u[0] *= k; u[1] *= k;
}
// Lit "x,y,angle;x,y,angle" dans motorLayout (sans toucher à rien si le texte est invalide).
// Pas de type MotorDef dans la signature : l'IDE Arduino déclare les fonctions en tête de
// fichier, avant la définition de la structure.
bool parseMotorLayout(const String& str) {
  int x0, y0, a0, x1, y1, a1;
  if (sscanf(str.c_str(), "%d,%d,%d;%d,%d,%d", &x0, &y0, &a0, &x1, &y1, &a1) != 6) return false;
  motorLayout[0].x = x0 / 100.0f; motorLayout[0].y = y0 / 100.0f; motorLayout[0].angle = (float)a0;
  motorLayout[1].x = x1 / 100.0f; motorLayout[1].y = y1 / 100.0f; motorLayout[1].angle = (float)a1;
  return true;
}
void motorLayoutLoad() {
  motorPrefs.begin("motors", true);
  String str = motorPrefs.getString("layout", "");
  p_motorMaxPct = motorPrefs.getFloat("maxPct", p_motorMaxPct);
  motorPrefs.end();
  if (str.length()) parseMotorLayout(str);
  computeMotorModel();
  Serial.println(String("[MOTEURS] Disposition ") + (str.length() ? str : String("par défaut (différentiel)"))
                 + " — " + (propTranslation ? "déplacement direct dans les 4 directions" : "pivoter puis avancer")
                 + ", puissance max " + String(p_motorMaxPct, 0) + " %");
}
// Applique des commandes (-1..1) aux 2 moteurs : limite de puissance, zone morte, rampe.
void applyMotorCommands(const float u[2]) {
  unsigned long now = millis();
  float dt = lastMotorApplyMs ? (now - lastMotorApplyMs) / 1000.0f : 0.05f;
  lastMotorApplyMs = now;
  dt = min(dt, 0.2f);
  float maxPwm = 255.0f * p_motorMaxPct / 100.0f;
  for (int i = 0; i < 2; i++) {
    float target = constrain(u[i], -1.0f, 1.0f) * maxPwm;
    if (fabsf(target) < MIN_PWM) target = 0;
    float step = MOTOR_RAMP_PWM_PER_S * dt;
    motorPwmNow[i] += constrain(target - motorPwmNow[i], -step, step);
    float v = motorPwmNow[i];
    motorThrust[i] = v;
    if (fabsf(v) < MIN_PWM * 0.5f) motorStop(i);
    else if (v > 0)                motorForward(i, (int)v);
    else                           motorReverse(i, (int)-v);
  }
}

float wrap180(float a) {
  while (a > 180.0f)   a -= 360.0f;
  while (a <= -180.0f) a += 360.0f;
  return a;
}

// Écart entre la direction de la sortie du tuyau et la direction de l'ancre (°, -180..180).
float hoseMisalignDeg() {
  Vec2 a = gpsToLocal(hoseAnchorLat, hoseAnchorLng);
  float hoseDir = atan2f(a.x - currentPos.x, a.y - currentPos.y) * 180.0f / PI;
  return wrap180(currentHeading + p_hoseOutletAngle - hoseDir);
}

// Rotation cumulée du tuyau — appelée à chaque tour de boucle, même à l'arrêt ou en pompage
// (le vent et le tuyau peuvent faire tourner le robot). Au démarrage, on suppose le tuyau posé
// sans torsion.
void hoseTrackTwist() {
  if (!hoseAnchorSet || !gpsValid || !compassReady) return;
  float e = hoseMisalignDeg();
  // Départ : disposition qui pivote → écart réel (le robot réalignera la sortie vers l'ancre) ;
  // avant/arrière + latéral (pas de pivot) → rotation comptée depuis le départ.
  hoseNav.twist = hoseNav.havePrev ? hoseNav.twist + wrap180(e - hoseNav.prevE) : (propTranslation ? 0.0f : e);
  hoseNav.prevE = e;
  hoseNav.havePrev = true;
}

// Choisit parmi avancer/reculer × tourner à gauche/à droite la manœuvre qui tourne le moins tout
// en gardant la rotation du tuyau sous p_hoseTwistMax (10° de marge, marche arrière un peu
// pénalisée). La ligne du tuyau pivote aussi pendant le trajet (en tournant autour de l'ancre) :
// la limite est vérifiée juste après le pivot ET à l'arrivée.
void hoseChooseMode(float bearingDeg) {
  Vec2 a = gpsToLocal(hoseAnchorLat, hoseAnchorLng);
  float hoseNow      = atan2f(a.x - currentPos.x, a.y - currentPos.y) * 180.0f / PI;
  float hoseAtTarget = atan2f(a.x - targetPos.x,  a.y - targetPos.y)  * 180.0f / PI;
  float sweep = wrap180(hoseAtTarget - hoseNow);
  float bestCost = 1e9f;
  for (int r = 0; r < 2; r++) {
    float d = wrap180((r ? bearingDeg + 180.0f : bearingDeg) - currentHeading);
    float deltas[2] = { d, d - (d >= 0 ? 360.0f : -360.0f) };
    for (int k = 0; k < 2; k++) {
      float afterPivot = hoseNav.twist + deltas[k];
      float worst = max(fabsf(afterPivot), fabsf(afterPivot - sweep));
      float cost = (worst <= p_hoseTwistMax - 10.0f ? 0.0f : 10000.0f + worst)
                 + fabsf(deltas[k]) + (r ? HOSE_REVERSE_PENALTY_DEG : 0.0f);
      if (cost < bestCost) { bestCost = cost; hoseNav.reverse = (r == 1); hoseNav.desiredTwist = afterPivot; }
    }
  }
  hoseNav.haveMode = true;
}

// Erreur de cap à corriger (°, >0 = pivoter à droite ; peut dépasser 180 pour faire le grand tour).
// Manœuvre choisie une fois par cible (la remettre en cause en plein trajet faisait hésiter le
// robot) ; une seule exception par cible : rotation devenue excessive (vent, tuyau qui tire).
bool hoseSafetyUsed = false;
float hoseSteer(float bearingDeg, int targetKey) {
  bool fresh  = !hoseNav.haveMode || hoseNav.targetKey != targetKey;
  bool unsafe = fabsf(hoseNav.twist) > p_hoseTwistMax + 40.0f && !hoseSafetyUsed;
  if (fresh || unsafe) {
    hoseChooseMode(bearingDeg);
    hoseSafetyUsed = !fresh;
    hoseNav.targetKey = targetKey;
    Serial.println(String("[TUYAU] cible ") + targetKey + (hoseNav.reverse ? " : marche arrière" : " : marche avant")
                   + ", rotation " + String(hoseNav.twist, 0) + "° -> " + String(hoseNav.desiredTwist, 0) + "°"
                   + (fresh ? "" : " (dévrillage)"));
  }
  float d = wrap180((hoseNav.reverse ? bearingDeg + 180.0f : bearingDeg) - currentHeading);
  float want = hoseNav.twist + d;
  while (want - hoseNav.desiredTwist > 180.0f)  want -= 360.0f;  // reste sur la branche choisie
  while (want - hoseNav.desiredTwist < -180.0f) want += 360.0f;
  hoseNav.desiredTwist = want;
  return want - hoseNav.twist;
}

void controlThrusters() {
  if (!gpsValid || !compassReady) { stopAllMotors(); return; }

  float dx = targetPos.x - currentPos.x, dy = targetPos.y - currentPos.y;
  float distToTarget = dist2D(currentPos, targetPos);
  if (distToTarget < ARRIVAL_THRESHOLD) { stopAllMotors(); return; }
  float effortDist = constrain(distToTarget * KP_THRUST / MAX_PWM, 0.0f, 1.0f); // ralentit en approchant
  float u[2];

  // ── Disposition avant/arrière + latéral : droit vers la cible, sans pivoter ──
  // Le robot ne peut pas tourner sur lui-même : la direction de la cible est exprimée dans son
  // propre repère (grâce à la boussole) et répartie entre le moteur avant/arrière et le latéral.
  if (propTranslation) {
    float h = currentHeading * PI / 180.0f;
    float w[3] = { (dx * cosf(h) - dy * sinf(h)) / distToTarget,   // vers la droite du robot
                   (dx * sinf(h) + dy * cosf(h)) / distToTarget,   // vers l'avant du robot
                   0.0f };
    // Tuyau : rotation surveillée mais pas corrigeable — au-delà de la limite, pause + alerte
    // (l'app l'affiche ; « Reprendre » laisse 1 min pour le dévriller ou repartir).
    if (hoseAnchorSet && hoseNav.havePrev && fabsf(hoseNav.twist) > p_hoseTwistMax + 20.0f
        && millis() > hoseAlarmGraceUntil && robotState == STATE_MOVING) {
      hoseAlarm = true;
      stopAllMotors();
      stateBeforePause = robotState;
      robotState = STATE_PAUSED;
      Serial.println("[TUYAU] Rotation " + String(hoseNav.twist, 0) + "° : trop vrillé, robot en pause");
      return;
    }
    allocateThrust(w, effortDist, u);
    applyMotorCommands(u);
    return;
  }

  // ── Disposition qui pivote (différentiel, ou latéral à l'avant) : pivoter puis avancer ──
  float bearingDeg = atan2f(dx, dy) * 180.0f / PI;               // 0 = Nord
  // Avec une ancre de tuyau : orientation qui ne vrille jamais le tuyau (voir hoseSteer) — le
  // robot peut reculer ou tourner « dans l'autre sens ». Sinon : cap direct vers la cible.
  // La clé de cible change à chaque case (curage) ou point de relevé (bathy).
  int targetKey = (bathyState != BATHY_IDLE) ? 100000 + bathyCurrentIdx : currentCellIdx;
  float relDeg = hoseAnchorSet ? hoseSteer(bearingDeg, targetKey)
                               : wrap180(bearingDeg - currentHeading); // >0 = pivoter à droite
  float relRad = constrain(relDeg, -180.0f, 180.0f) * PI / 180.0f;
  float dir = (hoseAnchorSet && hoseNav.reverse) ? -HOSE_REVERSE_FACTOR : 1.0f;

  // Pivoter d'abord, avancer ensuite : poussée seulement quand le robot est à moins de 60° du
  // bon cap, et d'autant plus qu'il est bien aligné (cos²) — avancer en tournant lui faisait
  // décrire des cercles autour de la cible (et vriller le tuyau) au lieu de l'atteindre.
  float align = fabsf(relDeg) < 60.0f ? cosf(relRad) * cosf(relRad) : 0.0f;
  float fwd  = dir * effortDist * align;
  float turn = constrain(relDeg * KP_TURN / MAX_PWM, -1.0f, 1.0f);
  // Répartition selon la disposition réelle des moteurs (voir allocateThrust)
  float w[3] = { 0.0f, fwd, turn };
  allocateThrust(w, max(fabsf(fwd), fabsf(turn)), u);
  applyMotorCommands(u);
}

// ─────────────────────────────────────────────────────────────────────
// NTRIP — corrections RTK depuis Centipède
// ─────────────────────────────────────────────────────────────────────
#define NTRIP_RETRY_AFTER_REFUSAL_MS 60000  // serveur qui refuse (point de montage inconnu…) : ne pas insister toutes les 10 s
#define NTRIP_SILENCE_MS             30000  // connecté mais plus rien reçu depuis : on se reconnecte
#define NTRIP_GGA_INTERVAL_MS        10000
#define NTRIP_CHUNK                    256
#define NTRIP_MAX_PER_LOOP            2048

// Position du robot envoyée au serveur NTRIP (trame NMEA GGA) : un point de montage « base la plus
// proche » en a besoin pour choisir la base ; une base fixe l'ignore simplement. Seulement avec un
// fix GPS (sans position, rien à envoyer).
void sendNtripGGA() {
  if (fixType < 2) return;
  double alat = fabs(gpsLat), alng = fabs(gpsLng);
  int latDeg = (int)alat, lngDeg = (int)alng;
  char lat[16], lng[16], body[128], line[160];
  snprintf(lat, sizeof lat, "%02d%08.5f", latDeg, (alat - latDeg) * 60.0);
  snprintf(lng, sizeof lng, "%03d%08.5f", lngDeg, (alng - lngDeg) * 60.0);
  int quality = (carrierType == 2) ? 4 : (carrierType == 1) ? 5 : 1;
  snprintf(body, sizeof body, "GPGGA,%02d%02d%02d.00,%s,%c,%s,%c,%d,%02d,1.0,%.1f,M,0.0,M,,",
           gps.getHour(), gps.getMinute(), gps.getSecond(),
           lat, gpsLat >= 0 ? 'N' : 'S', lng, gpsLng >= 0 ? 'E' : 'W',
           quality, gps.getSIV(), gpsAltMSL);
  uint8_t cs = 0;
  for (const char* p = body; *p; p++) cs ^= (uint8_t)*p;
  snprintf(line, sizeof line, "$%s*%02X\r\n", body, cs);
  ntripClient.print(line);
}

// Mode automatique : NTRIP_MOUNTPOINT vaut "AUTO" ("NEAREST" accepté aussi, ancien réglage).
bool ntripAutoMount() {
  return strcmp(NTRIP_MOUNTPOINT, "AUTO") == 0 || strcmp(NTRIP_MOUNTPOINT, "NEAREST") == 0;
}

// Choisit la base la plus proche du robot dans la liste publiée par le serveur (sourcetable :
// une ligne "STR;point_de_montage;...;latitude;longitude;..." par base, champs 1, 9 et 10).
// Lue ligne par ligne au fil de la réception, sans la garder en mémoire (des dizaines de Ko).
#define NTRIP_MAX_BASE_KM 35.0   // au-delà, le RTK centimétrique n'est plus garanti
bool findNearestMountpoint() {
  Serial.println("[NTRIP] Recherche de la base la plus proche...");
  WiFiClient c;
  if (!c.connect(NTRIP_HOST, NTRIP_PORT, 5000)) {
    Serial.println("[NTRIP] Echec connexion (liste des bases)");
    return false;
  }
  c.print("GET / HTTP/1.0\r\nUser-Agent: NTRIP AquaBot/1.0\r\nAuthorization: Basic " NTRIP_AUTH_B64 "\r\n\r\n");
  String best = "";
  double bestKm2 = 1e12;
  int count = 0, nearby = 0;
  double cosLat = cos(gpsLat * M_PI / 180.0);
  unsigned long t0 = millis();
  while ((c.connected() || c.available()) && millis() - t0 < 20000) {
    if (!c.available()) { delay(5); continue; }
    String line = c.readStringUntil('\n');
    if (line.startsWith("ENDSOURCETABLE")) break;
    if (!line.startsWith("STR;")) continue;
    String mount;
    double lat = 0, lon = 0;
    int field = 0, start = 0, len = line.length();
    for (int i = 0; i <= len; i++) {
      if (i < len && line[i] != ';') continue;
      if (field == 1)       mount = line.substring(start, i);
      else if (field == 9)  lat   = line.substring(start, i).toDouble();
      else if (field == 10) { lon = line.substring(start, i).toDouble(); break; }
      field++;
      start = i + 1;
    }
    if (!mount.length() || (lat == 0 && lon == 0)) continue;
    count++;
    double dy = (lat - gpsLat) * 111.32, dx = (lon - gpsLng) * 111.32 * cosLat;
    double km2 = dx * dx + dy * dy;
    if (km2 <= NTRIP_MAX_BASE_KM * NTRIP_MAX_BASE_KM) nearby++;
    if (km2 < bestKm2) { bestKm2 = km2; best = mount; }
  }
  c.stop();
  if (!best.length()) {
    Serial.println("[NTRIP] Aucune base trouvée dans la liste du serveur");
    return false;
  }
  double km = sqrt(bestKm2);
  ntripMount       = best;
  ntripBaseKm      = km;
  ntripBasesNearby = nearby;
  Serial.println("[NTRIP] Base la plus proche : " + best + " à " + String(km, 1) + " km (" + String(nearby) + " à moins de "
                 + String((int)NTRIP_MAX_BASE_KM) + " km, " + String(count) + " au total)"
                 + (km > NTRIP_MAX_BASE_KM ? " — trop loin pour une précision centimétrique garantie" : ""));
  return true;
}

bool connectNTRIP() {
  ntripRetryDelay = NTRIP_RECONNECT_MS;
  if (ntripAutoMount() && !ntripMount.length()) {
    // Il faut une position pour savoir quelle base est la plus proche.
    if (fixType < 3) {
      if (!ntripWaitFixLogged) Serial.println("[NTRIP] En attente d'une position GPS pour choisir la base la plus proche");
      ntripWaitFixLogged = true;
      return false;
    }
    if (!findNearestMountpoint()) { ntripRetryDelay = NTRIP_RETRY_AFTER_REFUSAL_MS; return false; }
  }
  if (!ntripAutoMount()) ntripMount = NTRIP_MOUNTPOINT;

  Serial.println("[NTRIP] Connexion à " NTRIP_HOST " (base " + ntripMount + ")...");
  if (!ntripClient.connect(NTRIP_HOST, NTRIP_PORT, 5000)) {
    Serial.println("[NTRIP] Echec connexion");
    return false;
  }
  String req = "GET /" + ntripMount + " HTTP/1.0\r\n"
               "User-Agent: NTRIP AquaBot/1.0\r\n"
               "Authorization: Basic " NTRIP_AUTH_B64 "\r\n"
               "\r\n";
  ntripClient.print(req);

  // Première ligne de la réponse : "ICY 200 OK" (ou "HTTP/1.x 200") = flux de corrections ;
  // "SOURCETABLE 200 OK" = point de montage inconnu (le serveur renvoie alors la liste de ses
  // bases, des dizaines de Ko, puis coupe) ; "HTTP/1.x 401" = identifiants refusés. Avant, la
  // réponse n'était pas vérifiée : "corrections RTK actives" s'affichait dans tous les cas.
  unsigned long t0 = millis();
  while (!ntripClient.available() && ntripClient.connected() && millis() - t0 < 5000) delay(10);
  String status = ntripClient.readStringUntil('\n');
  status.trim();
  bool ok = status.startsWith("ICY 200") || (status.startsWith("HTTP/1.") && status.indexOf(" 200") > 0);
  if (!ok) {
    if (status.startsWith("SOURCETABLE")) {
      Serial.println("[NTRIP] Base \"" + ntripMount + "\" inconnue du serveur"
                     + String(ntripAutoMount() ? " — nouvelle recherche au prochain essai"
                                               : " — vérifier NTRIP_MOUNTPOINT (config.h), ou mettre \"AUTO\""));
    } else {
      Serial.println("[NTRIP] Refusé par le serveur : " + (status.length() ? status : String("(pas de réponse)")));
    }
    ntripClient.stop();
    ntripRetryDelay = NTRIP_RETRY_AFTER_REFUSAL_MS;
    if (ntripAutoMount()) ntripMount = "";  // base peut-être retirée du réseau : en rechoisir une
    return false;
  }
  if (status.startsWith("HTTP/")) {  // en-têtes HTTP à sauter jusqu'à la ligne vide
    for (int i = 0; i < 30; i++) {
      String h = ntripClient.readStringUntil('\n');
      if (h == "\r" || h.length() == 0) break;
    }
  }
  ntripConnected     = true;
  ntripLastDataMs    = millis();
  ntripLastGgaMs     = millis();
  ntripLastLogMs     = millis();
  ntripBytesSinceLog = 0;
  sendNtripGGA();
  Serial.println("[NTRIP] Connecté (" + status + ") — en attente des corrections");
  return true;
}

void handleNTRIP() {
  unsigned long now = millis();
  if (!ntripConnected || !ntripClient.connected()) {
    if (ntripConnected) {
      Serial.println("[NTRIP] Connexion perdue");
      ntripClient.stop();
    }
    ntripConnected = false;
    if (now - ntripLastTry > ntripRetryDelay) {
      ntripLastTry = now;
      connectNTRIP();
    }
    return;
  }

  // Transfert des corrections RTCM vers le ZED-F9P PAR PAQUETS, plafonné à chaque tour de boucle.
  // Avant : octet par octet, tant qu'il restait des données — le récepteur u-blox ignore les
  // écritures I2C d'un seul octet, et ce transfert lent ne rattrapait jamais le débit du
  // serveur : loop() restait bloquée ici (ni télémétrie, ni écran) jusqu'au plantage.
  // Sans GPS détecté, on vide quand même le socket pour qu'il ne se bouche pas.
  uint8_t buf[NTRIP_CHUNK];
  size_t moved = 0;
  while (moved < NTRIP_MAX_PER_LOOP) {
    int avail = ntripClient.available();
    if (avail <= 0) break;
    int n = ntripClient.read(buf, min(avail, NTRIP_CHUNK));
    if (n <= 0) break;
    if (gpsDetected) gps.pushRawData(buf, n);
    moved += n;
  }
  if (moved) {
    ntripLastDataMs = now;
    ntripBytesSinceLog += moved;
  } else if (fixType >= 2 && now - ntripLastDataMs > NTRIP_SILENCE_MS) {
    // Seulement avec une position : un point de montage « base la plus proche » n'envoie rien
    // tant qu'il n'a pas reçu de GGA, ce qui est normal sans fix (en intérieur par exemple).
    Serial.println("[NTRIP] Plus aucune correction reçue depuis 30 s — reconnexion");
    ntripClient.stop();
    ntripConnected = false;
    return;
  }

  if (now - ntripLastGgaMs >= NTRIP_GGA_INTERVAL_MS) {
    ntripLastGgaMs = now;
    sendNtripGGA();
  }
  if (now - ntripLastLogMs >= 30000) {
    ntripLastLogMs = now;
    Serial.println("[NTRIP] " + String(ntripBytesSinceLog) + " octets de corrections reçus en 30 s");
    ntripBytesSinceLog = 0;
  }
}

bool ntripReceiving() {
  return ntripConnected && (millis() - ntripLastDataMs) < 15000;
}

// ─────────────────────────────────────────────────────────────────────
// GPS
// ─────────────────────────────────────────────────────────────────────
// Liste les adresses qui répondent sur le bus I2C (GPS 0x42, écran 0x3C, boussole 0x30).
void i2cScan() {
  String found = "";
  for (uint8_t a = 1; a < 127; a++) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) {
      char buf[8];
      snprintf(buf, sizeof(buf), " 0x%02X", a);
      found += buf;
    }
  }
  Serial.println("[I2C] Appareils qui répondent :" + (found.length() ? found : String(" aucun")));
}

// (Ré)initialise le GPS. Chaque étape est vérifiée et affichée, pour savoir laquelle échoue.
bool gpsConfigure() {
  if (!gps.begin()) {
    Serial.println("[GPS] ZED-F9P non détecté — vérifier câblage I2C");
    return false;
  }
  bool okOut  = gps.setI2COutput(COM_TYPE_UBX);
  bool okRate = gps.setNavigationFrequency(GPS_FREQ);
  bool okAuto = gps.setAutoPVT(!gpsPolling);
  Serial.println(String("[GPS] ZED-F9P OK — sortie UBX ") + (okOut ? "ok" : "ECHEC")
                 + ", " + String(GPS_FREQ) + " Hz " + (okRate ? "ok" : "ECHEC")
                 + ", mode " + (gpsPolling ? "interrogation " : "PVT auto ") + (okAuto ? "ok" : "ECHEC"));
  return true;
}

// Relance le GPS s'il ne donne plus aucune position (voir GPS_SILENT_MS), ou s'il n'avait pas
// été détecté au démarrage — avant, il fallait redémarrer tout le robot.
void gpsWatchdog() {
  unsigned long now = millis();
  unsigned long since = lastPvtMs ? now - lastPvtMs : now;
  if (since < GPS_SILENT_MS || now - lastGpsReinitMs < GPS_SILENT_MS) return;
  lastGpsReinitMs = now;
  gpsReinits++;
  if (gpsDetected && gpsReinits >= 2) gpsPolling = !gpsPolling; // essaie l'autre mode de lecture
  Serial.println("[GPS] Aucune position reçue depuis " + String(since / 1000) + " s — relance n°"
                 + String(gpsReinits) + (gpsPolling ? " (mode interrogation)" : " (mode PVT auto)"));
  i2cScan();
  gpsDetected = gpsConfigure();
}

void readGPS() {
  if (!gpsDetected) return;
  // En mode interrogation, chaque getPVT() envoie une demande et attend la réponse : pas plus
  // de 4 fois par seconde pour ne pas ralentir la boucle.
  static unsigned long lastPoll = 0;
  if (gpsPolling) {
    if (millis() - lastPoll < 250) return;
    lastPoll = millis();
  }
  if (!gps.getPVT(gpsPolling ? 250 : 100)) return;
  lastPvtMs = millis();
  gpsPvtCount++;
  fixType     = gps.getFixType();
  carrierType = gps.getCarrierSolutionType(); // 0=no RTK, 1=float, 2=fixed
  gpsLat      = gps.getLatitude()  * 1e-7;
  gpsLng      = gps.getLongitude() * 1e-7;
  gpsAccuracy = gps.getPositionAccuracy() / 1000.0f; // mm → m
  gpsSpeed    = gps.getGroundSpeed() / 1000.0f;      // mm/s → m/s
  gpsHeading  = gps.getHeading() * 1e-5f;             // 1e-5° → °
  gpsAltMSL   = gps.getAltitudeMSL() / 1000.0f;       // mm → m
  gpsVAcc     = gps.getVerticalAccEst() / 1000.0f;    // mm → m
  gpsSIV      = gps.getSIV();

  // Position valide si fix 3D ET origine chargée
  gpsValid = (fixType >= 3) && originLoaded;
  if (gpsValid) {
    currentPos = gpsToLocal(gpsLat, gpsLng);
  }
  updateWaterLevel();
}

// Niveau de la surface de l'eau = altitude de l'antenne − hauteur de l'antenne au-dessus de l'eau.
// Seulement en RTK fixé : en RTK flottant ou en GPS simple, l'erreur verticale (décimètres à
// mètres) dépasserait les variations de niveau qu'on cherche à suivre. Filtre passe-bas pour
// lisser vagues et roulis, le vrai niveau ne variant que lentement (pompage, pluie).
void updateWaterLevel() {
  if (carrierType != 2 || gpsVAcc > WATER_LEVEL_MAX_VACC) return;
  float sample = gpsAltMSL - p_antennaHeight;
  unsigned long now = millis();
  if (!waterLevelFresh()) {
    waterSurfaceAlt = sample;
  } else {
    float dt = (now - lastWaterLevelMs) / 1000.0f;
    waterSurfaceAlt += (dt / (WATER_LEVEL_FILTER_TAU_S + dt)) * (sample - waterSurfaceAlt);
  }
  lastWaterLevelMs    = now;
  waterLevelEverValid = true;
}

bool waterLevelAgeBelow(unsigned long maxAgeMs) {
  return waterLevelEverValid && (millis() - lastWaterLevelMs) <= maxAgeMs;
}
bool waterLevelFresh() { return waterLevelAgeBelow(WATER_LEVEL_STALE_MS); }

// ─────────────────────────────────────────────────────────────────────
// FIREBASE FIRESTORE REST
// ─────────────────────────────────────────────────────────────────────
String firestoreURL(const String& collection, const String& docId) {
  return "https://firestore.googleapis.com/v1/projects/"
         FIREBASE_PROJECT "/databases/(default)/documents/"
         + collection + "/" + docId + "?key=" FIREBASE_API_KEY;
}

int lastGetCode   = 0;  // dernier code HTTP de lecture Firestore (commandes) — pour debug/écran
int lastPatchCode = 0;  // dernier code HTTP d'écriture Firestore (télémétrie) — pour debug/écran

// ── Réseau sur le 2e cœur de l'ESP32 ─────────────────────────────────
// Chaque échange avec Firestore passe par la 4G et prend de quelques centaines de ms à plus
// d'une seconde. Avant, ils se faisaient dans loop() : pendant ce temps, plus rien ne pilotait
// les moteurs (boussole, GPS, corrections ignorés jusqu'à 1-2 s), de quoi faire tourner le
// robot trop loin ou dépasser sa case. Désormais une tâche dédiée (netTask, cœur 0) fait tous
// les échanges HTTPS ; loop() (cœur 1) ne fait que piloter, sans jamais attendre le réseau. Les
// deux se passent des textes (commande reçue, télémétrie à envoyer) sous verrou (netMutex).
// La connexion sécurisée est aussi gardée ouverte entre deux échanges (keep-alive) : avant,
// chaque envoi refaisait toute la poignée de main TLS, le plus lent sur une liaison 4G.
SemaphoreHandle_t netMutex = nullptr;
String netCmdRaw;            bool netCmdReady = false;          // dernière commande reçue → loop()
String netTargetsRaw;        bool netTargetsReady = false;      // cibles par case reçues → loop()
volatile bool netTargetsWanted = false;                         // loop() demande les cibles
String netTelemetryBody;     bool netTelemetryPending = false;  // loop() → envoi
WiFiClientSecure netClient;
HTTPClient       netHttp;

String firestoreGet(const String& col, const String& doc) {
  // Une commande avec un long tracé peut faire plusieurs dizaines de Ko : délai large.
  netHttp.setReuse(true);
  netHttp.begin(netClient, firestoreURL(col, doc));
  netHttp.setTimeout(15000);
  int code = netHttp.GET();
  lastGetCode = code;
  if (code != 200) {
    Serial.println("[FIRESTORE GET] échec " + col + "/" + doc + " → code " + String(code));
  }
  String result = (code == 200) ? netHttp.getString() : "";
  netHttp.end();
  return result;
}

bool firestorePatch(const String& col, const String& doc, const String& body) {
  netHttp.setReuse(true);
  netHttp.begin(netClient, firestoreURL(col, doc));
  netHttp.setTimeout(15000);
  netHttp.addHeader("Content-Type", "application/json");
  int code = netHttp.PATCH(body);
  lastPatchCode = code;
  if (code != 200 && code != 201) {
    Serial.println("[FIRESTORE PATCH] échec " + col + "/" + doc + " → code " + String(code));
  }
  netHttp.end();
  return (code == 200 || code == 201);
}

void netTask(void* arg) {
  netClient.setInsecure();
  netClient.setTimeout(15000);
  unsigned long lastPoll = 0;
  for (;;) {
    if (WiFi.status() == WL_CONNECTED) {
      // Télémétrie en attente (préparée par loop())
      String body; bool send = false;
      xSemaphoreTake(netMutex, portMAX_DELAY);
      if (netTelemetryPending) { body = netTelemetryBody; netTelemetryPending = false; send = true; }
      xSemaphoreGive(netMutex);
      if (send) firestorePatch("aquabot_telemetry", ROBOT_ID, body);

      // Commandes
      if (millis() - lastPoll >= COMMAND_POLL_MS) {
        lastPoll = millis();
        String raw = firestoreGet("aquabot_commands", ROBOT_ID);
        if (raw.length()) {
          xSemaphoreTake(netMutex, portMAX_DELAY);
          netCmdRaw = raw; netCmdReady = true;
          xSemaphoreGive(netMutex);
        }
        // Cibles par case demandées par loop() (début de chantier)
        if (netTargetsWanted) {
          netTargetsWanted = false;
          String t = firestoreGet("aquabot_commands", String(ROBOT_ID) + "_targets");
          xSemaphoreTake(netMutex, portMAX_DELAY);
          netTargetsRaw = t; netTargetsReady = true;
          xSemaphoreGive(netMutex);
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(20));
  }
}

void netStart() {
  netMutex = xSemaphoreCreateMutex();
  // 16 Ko de pile : la poignée de main TLS en a besoin. Cœur 0 (celui du WiFi), loop() reste sur le cœur 1.
  xTaskCreatePinnedToCore(netTask, "net", 16384, nullptr, 1, nullptr, 0);
}

// ─────────────────────────────────────────────────────────────────────
// ÉCRAN OLED — état en direct (WiFi, Firebase, GPS, dernière commande)
// ─────────────────────────────────────────────────────────────────────
void oledSetup() {
  oledOk = oled.begin(SSD1306_SWITCHCAPVCC, OLED_I2C_ADDR);
  if (!oledOk) {
    Serial.println("[OLED] Non détecté (adresse 0x3C) — écran désactivé, le reste continue normalement");
    return;
  }
  oled.setTextColor(SSD1306_WHITE);
  oled.setTextSize(1);
  oled.clearDisplay();
  oled.setCursor(0, 0);
  oled.println("AquaBot");
  oled.println("Demarrage...");
  oled.display();
}

void oledUpdate() {
  if (!oledOk) return;
  oled.clearDisplay();
  oled.setCursor(0, 0);
  // Pas de ligne de titre décorative ici : à 8 lignes de texte (taille 1 = 8px/ligne), l'écran
  // 128x64 est déjà plein — chaque ligne compte.

  oled.print("WiFi: ");
  oled.println(WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString() : "deconnecte");

  // tx = écriture télémétrie, rx = lecture commandes — codes HTTP bruts (200/201 = OK,
  // 0 = pas encore tenté, tout le reste = vraie erreur, ex. 404 = étang/robot introuvable)
  oled.print("FB tx:"); oled.print(lastPatchCode);
  oled.print(" rx:");   oled.println(lastGetCode);

  // GPS + boussole sur une seule ligne pour laisser la place aux infos de progression
  // ci-dessous (écran déjà plein à 7 lignes de texte sur 64px de haut).
  // État réel du fix (gpsValid exige en plus un étang alloué : il affichait "---" même avec
  // une position) + nombre de satellites — 20 caractères max (21 par ligne à cette taille).
  oled.print("GPS:");
  if (!gpsDetected) oled.print("absent");
  else {
    oled.print(carrierType == 2 ? "RTKfix" : carrierType == 1 ? "RTKflt" : fixType >= 3 ? "3D" : "---");
    oled.print(" "); oled.print(gpsSIV); oled.print("s");
  }
  oled.print(" B:");
  oled.println(compassReady ? "ok" : "non");

  // État RÉEL du robot (pas la dernière commande reçue, qui peut être un no-op — ex. "start"
  // envoyé alors que le robot est encore STATE_PAUSED, refusé par pollCommands : l'état réel
  // resterait "paused" malgré la commande "start" reçue).
  oled.print("Etat: ");
  switch (robotState) {
    case STATE_IDLE:       oled.println("pret");    break;
    case STATE_MOVING:     oled.println("deplace."); break;
    case STATE_DESCENDING:
    case STATE_PUMPING:
    case STATE_ASCENDING:  oled.println("pompage"); break;
    case STATE_PAUSED:     oled.println("pause");   break;
    case STATE_DONE:       oled.println("termine"); break;
    case STATE_MANUAL:     oled.println("manuel");  break;
    default:               oled.println("?");       break;
  }

  // Nom de l'étang (tronqué si besoin — l'écran est large de 21 caractères environ à cette
  // taille de police, et un texte trop long reviendrait à la ligne, décalant tout en dessous).
  oled.print("Etang:");
  String pn = currentPondName;
  if (pn.length() > 14) pn = pn.substring(0, 13) + ".";
  oled.println(pn);

  if (!plannedPath.empty()) {
    oled.print("Case: "); oled.print(currentCellIdx + 1);
    oled.print("/");      oled.println((int)plannedPath.size());
  }

  oled.print("Cap: "); oled.print((int)currentHeading); oled.println((char)248); // ° (police CP437 par défaut)

  oled.display();
}

// Helpers format Firestore
// double + 8 décimales pour lat/lng : en float à 6 décimales, une coordonnée GPS perdait toute
// précision au-delà de ~0,4 m, ce qui annulait la précision centimétrique du RTK côté app.
String fsDp(double v, int decimals) { return "{\"doubleValue\":" + String(v, decimals) + "}"; }
String fsD(double v)       { return fsDp(v, 6); }
String fsI(int v)          { return "{\"integerValue\":" + String(v) + "}"; }
String fsS(const String& s){ return "{\"stringValue\":\"" + s + "\"}"; }
String fsB(bool b)         { return String("{\"booleanValue\":") + (b?"true":"false") + "}"; }

// Champ numérique Firestore reçu : le SDK JS de l'app envoie les nombres ronds (ex. 45, 2) en
// integerValue — une CHAÎNE, voir timestamp dans pollCommands() — et les autres en doubleValue.
// Lire seulement doubleValue faisait retomber silencieusement sur la valeur par défaut dès qu'un
// réglage était un nombre rond (ex. durée de pompage réglée à 45 s → 30 s utilisés).
float fsNum(JsonVariant f, float def) {
  if (!f["doubleValue"].isNull())  return f["doubleValue"].as<float>();
  if (!f["integerValue"].isNull()) return atof(f["integerValue"].as<const char*>());
  return def;
}

// Remet le robot à zéro (job de curage ET relevé bathymétrique) sans rien désactiver d'autre —
// utilisé par "stop" et par "assign" (changement d'étang alloué), voir plus bas.
void resetRobotJob() {
  stopAllMotors();
  pumpOff();
  mixerOff();
  pumpDepth      = 0;
  miniCyclesDone = 0;
  currentCellIdx = 0;
  robotState     = STATE_IDLE;
  bathyState      = BATHY_IDLE;
  bathyCurrentIdx = 0;
  bathyDepth      = 0;
  bathyMudFound   = false;
  pendingTargetsJob = "";
}

// ─────────────────────────────────────────────────────────────────────
// CIBLES DE POMPAGE PAR CASE
// ─────────────────────────────────────────────────────────────────────
// Document aquabot_commands/<ROBOT_ID>_targets, écrit par l'app en même temps (écriture
// atomique) que la commande "start" qui le référence par son identifiant de chantier (job).
// Format de cellTargets, une entrée par case du tracé, dans le même ordre : "pleine,partielle"
// en centimètres sous la surface au niveau de référence waterAltRef ; préfixe "d" = profondeurs
// sans altitude connue (pas de relevé géoréférencé), donc non corrigibles du niveau d'eau.
void handleTargetsRaw(const String& raw) {
  targetsFetchAttempts++;
  DynamicJsonDocument doc(32768);
  bool ok = !raw.isEmpty() && deserializeJson(doc, raw) == DeserializationError::Ok;
  JsonObject f = doc["fields"];
  String job = ok ? (f["job"]["stringValue"] | "") : "";

  if (!ok || job != pendingTargetsJob) {
    Serial.println("[CIBLES] Non disponibles (essai " + String(targetsFetchAttempts) + "/" + String(TARGETS_FETCH_MAX_ATTEMPTS) + ")");
    if (targetsFetchAttempts >= TARGETS_FETCH_MAX_ATTEMPTS) {
      pendingTargetsJob = "";
      Serial.println("[CIBLES] Abandon — profondeur uniforme des paramètres utilisée");
    }
    return;
  }

  cellFullDepth.clear(); cellPartialDepth.clear(); cellCorrectable.clear();
  String s = f["cellTargets"]["stringValue"] | "";
  int pos = 0;
  while (pos < (int)s.length()) {
    int sep = s.indexOf(';', pos);
    String tok = (sep == -1) ? s.substring(pos) : s.substring(pos, sep);
    bool correctable = !tok.startsWith("d");
    if (!correctable) tok = tok.substring(1);
    int comma = tok.indexOf(',');
    if (comma > 0) {
      cellFullDepth.push_back(tok.substring(0, comma).toFloat() / 100.0f);
      cellPartialDepth.push_back(tok.substring(comma + 1).toFloat() / 100.0f);
      cellCorrectable.push_back(correctable ? 1 : 0);
    }
    if (sep == -1) break;
    pos = sep + 1;
  }
  cellTargetsHaveRef     = f["hasWaterAltRef"]["booleanValue"] | false;
  cellTargetsWaterAltRef = fsNum(f["waterAltRef"], 0);
  pendingTargetsJob      = "";

  if (cellFullDepth.size() != plannedPath.size()) {
    Serial.println("[CIBLES] Nombre de cases incohérent (" + String(cellFullDepth.size()) + " vs " + String(plannedPath.size()) + ") — ignorées");
    cellFullDepth.clear(); cellPartialDepth.clear(); cellCorrectable.clear();
    return;
  }
  Serial.println("[CIBLES] " + String(cellFullDepth.size()) + " cases"
                 + (cellTargetsHaveRef ? ", niveau d'eau de référence " + String(cellTargetsWaterAltRef, 3) + "m" : ", sans référence d'altitude"));
}

const char* targetsSourceStr() {
  if (pendingTargetsJob.length()) return "loading";
  if (!cellFullDepth.empty())     return "bathy";
  return "uniform";
}

// De combien le niveau d'eau a varié depuis le niveau de référence des cibles (positif = l'eau
// est montée, la vase est donc plus profonde sous la surface). 0 si la case n'est pas issue d'un
// relevé géoréférencé, si aucun niveau récent n'est connu, ou si l'écart est aberrant (mauvais
// fix, hauteur d'antenne mal réglée...) — on retombe alors sur les profondeurs du relevé.
// Contrairement au géoréférencement d'un relevé (strict, WATER_LEVEL_STALE_MS), la pompe garde le
// dernier niveau connu pendant une coupure du fix RTK : le niveau réel ne varie que lentement.
float currentDepthShift() {
  if (!cellTargetsHaveRef || !waterLevelAgeBelow(WATER_LEVEL_HOLD_MS)) return 0;
  if (currentCellIdx >= (int)cellCorrectable.size() || !cellCorrectable[currentCellIdx]) return 0;
  float shift = waterSurfaceAlt - cellTargetsWaterAltRef;
  return (fabsf(shift) > WATER_LEVEL_MAX_SHIFT) ? 0 : shift;
}

// Profondeurs de travail de la case courante, sous la surface ACTUELLE : cibles par case de
// l'app corrigées du niveau d'eau, sinon profondeur uniforme des paramètres (ancien comportement).
void currentCellDepths(float &fullDepth, float &partialDepth) {
  if (currentCellIdx < (int)cellFullDepth.size()) {
    float shift  = currentDepthShift();
    fullDepth    = cellFullDepth[currentCellIdx]    + shift;
    partialDepth = cellPartialDepth[currentCellIdx] + shift;
  } else {
    fullDepth    = p_waterDepth + p_mudDepth;
    partialDepth = p_waterDepth;
  }
  fullDepth    = constrain(fullDepth, 0.05f, PUMP_MAX_DEPTH);
  partialDepth = constrain(partialDepth, 0.0f, fullDepth);
}

// ─────────────────────────────────────────────────────────────────────
// LECTURE DES COMMANDES
// ─────────────────────────────────────────────────────────────────────
void handleCommandRaw(const String& raw) {
  if (raw.isEmpty()) return;

  // Une commande "start" avec un tracé (plannedPath) de nombreuses cases peut largement
  // dépasser quelques Ko de JSON une fois mis en forme par l'API REST Firestore (chaque case
  // coûte ~80-100 octets avec l'emballage mapValue/fields/doubleValue) — 8192 octets était
  // insuffisant et faisait échouer le parsing (NoMemory) sur un tracé réaliste, silencieusement
  // ignoré ici avant l'ajout de ces logs.
  DynamicJsonDocument doc(32768);
  DeserializationError err = deserializeJson(doc, raw);
  if (err != DeserializationError::Ok) {
    Serial.println("[CMD DEBUG] JSON invalide (" + String(err.c_str()) + "), taille=" + String(raw.length()));
    return;
  }

  JsonObject fields = doc["fields"];
  if (fields.isNull()) {
    Serial.println("[CMD DEBUG] pas de champ 'fields', taille=" + String(raw.length()));
    return;
  }

  String cmd = fields["command"]["stringValue"] | "";
  // L'API REST Firestore encode les integerValue en CHAÎNE (pas en nombre JSON brut),
  // pour ne pas perdre de précision sur les int64 côté JS — ArduinoJson ne convertit
  // jamais une chaîne en nombre automatiquement (ts valait donc toujours 0 ici, et la
  // commande était systématiquement ignorée ci-dessous, silencieusement).
  const char* tsRaw = fields["timestamp"]["integerValue"] | "0";
  long long ts = atoll(tsRaw);

  // Ignorer les vieilles commandes déjà traitées
  static long long lastCmdTs = 0;
  if (ts <= lastCmdTs) return;
  lastCmdTs = ts;

  Serial.println("[CMD] " + cmd);
  // L'app transmet l'étang visé dans chaque commande — on le retient pour router la télémétrie
  // vers le bon étang (aquabot_telemetry porte aussi cet id, voir sendTelemetry()), sans jamais
  // avoir besoin de coder un étang en dur ici.
  String pondIdField = fields["pondId"]["stringValue"] | "";
  if (pondIdField.length()) currentPondId = pondIdField;
  String pondNameField = fields["pondName"]["stringValue"] | "";
  if (pondNameField.length()) currentPondName = pondNameField;
  // Hauteur de l'antenne GPS au-dessus de l'eau (réglage de l'app), jointe à chaque commande.
  p_antennaHeight = fsNum(fields["antennaHeight"], p_antennaHeight);
  // Disposition des moteurs + puissance max (voir computeMotorModel) — gardées en mémoire
  String motorsField = fields["motors"]["stringValue"] | "";
  float maxPct = constrain(fsNum(fields["motorMaxPct"], p_motorMaxPct), 10.0f, 100.0f);
  if ((motorsField.length() && parseMotorLayout(motorsField)) || maxPct != p_motorMaxPct) {
    bool wasTranslation = propTranslation;
    p_motorMaxPct = maxPct;
    computeMotorModel();
    if (wasTranslation != propTranslation) { hoseNav.havePrev = false; hoseNav.haveMode = false; }
    motorPrefs.begin("motors", false);
    if (motorsField.length()) motorPrefs.putString("layout", motorsField);
    motorPrefs.putFloat("maxPct", p_motorMaxPct);
    motorPrefs.end();
    if (wasTranslation != propTranslation || motorsField.length())
      Serial.println(String("[MOTEURS] ") + motorsField + " — "
                     + (propTranslation ? "déplacement direct dans les 4 directions" : "pivoter puis avancer"));
  }
  // Tuyau : ancre sur la berge + sortie sur le robot + rotation max (voir hoseSteer)
  if (!fields["hoseAnchorLat"].isNull()) {
    double la = fields["hoseAnchorLat"]["doubleValue"] | 0.0;
    double lo = fields["hoseAnchorLng"]["doubleValue"] | 0.0;
    bool changed = !hoseAnchorSet || fabs(la - hoseAnchorLat) > 1e-7 || fabs(lo - hoseAnchorLng) > 1e-7;
    hoseAnchorLat = la; hoseAnchorLng = lo;
    hoseAnchorSet = (la != 0 || lo != 0);
    p_hoseOutletAngle = fsNum(fields["hoseOutletAngle"], p_hoseOutletAngle);
    p_hoseTwistMax    = constrain(fsNum(fields["hoseTwistMax"], p_hoseTwistMax), 60.0f, 170.0f);
    // Nouvelle ancre (autre étang, ancre déplacée) : tuyau supposé reposé sans torsion
    if (changed) { hoseNav.havePrev = false; hoseNav.haveMode = false; }
  }
  oledUpdate();  // réaction immédiate sur l'écran dès qu'une action de l'app arrive

  // ── START ─────────────────────────────────────────────────────────
  // Refusé pendant un relevé bathymétrique (bathyState != BATHY_IDLE) : les deux partagent
  // targetPos/currentPos/controlThrusters(), jamais en même temps.
  if (cmd == "start" && (robotState == STATE_IDLE || robotState == STATE_DONE) && bathyState == BATHY_IDLE) {

    // Origine KML
    originLat    = fields["originLat"]["doubleValue"] | 0.0;
    originLng    = fields["originLng"]["doubleValue"] | 0.0;
    originLoaded = (originLat != 0 || originLng != 0);

    // Parcours planifié — encodé en chaîne compacte "x,y;x,y;..." côté app (voir
    // sendRobotCommand() dans js/app.js) plutôt qu'en tableau Firestore de maps imbriquées :
    // un tracé de quelques centaines de cases dépassait 60 Ko sous cette dernière forme, ce qui
    // dépassait le délai de téléchargement ET le buffer JSON côté ESP32.
    plannedPath.clear();
    String pathStr = fields["pathCompact"]["stringValue"] | "";
    int pos = 0;
    while (pos < (int)pathStr.length()) {
      int sep = pathStr.indexOf(';', pos);
      String pair = (sep == -1) ? pathStr.substring(pos) : pathStr.substring(pos, sep);
      int comma = pair.indexOf(',');
      if (comma > 0) {
        Vec2 p;
        p.x = pair.substring(0, comma).toFloat();
        p.y = pair.substring(comma + 1).toFloat();
        plannedPath.push_back(p);
      }
      if (sep == -1) break;
      pos = sep + 1;
    }

    // Paramètres
    p_pumpTime         = fsNum(fields["pumpTime"],         30.0f);
    p_waterDepth       = fsNum(fields["waterDepth"],       2.0f);
    p_mudDepth         = fsNum(fields["mudDepth"],         0.3f);
    p_pumpDescentSpeed = fsNum(fields["pumpDescentSpeed"], 0.05f);
    p_pumpAscentSpeed  = fsNum(fields["pumpAscentSpeed"],  0.08f);
    p_miniCycles       = (int)fsNum(fields["miniCycles"],  3);
    p_pumpFlow         = fsNum(fields["pumpFlow"],         500.0f);

    // Cibles de pompage par case : document séparé (trop volumineux pour tenir dans celui-ci
    // avec le tracé), récupéré juste après dans loop() une fois ce document-ci libéré de la
    // mémoire — voir fetchCellTargets(). En attendant, le robot part déjà vers la 1re case.
    cellFullDepth.clear(); cellPartialDepth.clear(); cellCorrectable.clear();
    cellTargetsHaveRef   = false;
    pendingTargetsJob    = fields["targetsJob"]["stringValue"] | "";
    targetsFetchAttempts = 0;

    if (!plannedPath.empty()) {
      currentCellIdx = 0;
      targetPos      = plannedPath[0];
      robotState     = STATE_MOVING;
      Serial.println("[START] " + String(plannedPath.size()) + " cases");
    }
  }

  // ── PAUSE ─────────────────────────────────────────────────────────
  else if (cmd == "pause" && robotState == STATE_MOVING) {
    stateBeforePause = robotState;
    stopAllMotors();
    robotState = STATE_PAUSED;
  }

  // ── RESUME ────────────────────────────────────────────────────────
  else if (cmd == "resume" && robotState == STATE_PAUSED) {
    robotState = stateBeforePause;
    if (hoseAlarm) { hoseAlarm = false; hoseAlarmGraceUntil = millis() + 60000UL; }
  }

  // ── STOP ──────────────────────────────────────────────────────────
  else if (cmd == "stop") {
    resetRobotJob();
  }

  // ── BOUSSOLE : étalonnage / sens ─────────────────────────────────
  // Uniquement robot à l'arrêt : pendant l'étalonnage, le cap n'est pas fiable.
  else if (cmd == "compass_cal_start" && compassReady
           && (robotState == STATE_IDLE || robotState == STATE_DONE) && bathyState == BATHY_IDLE) {
    compassCalStart();
  }
  else if (cmd == "compass_cal_stop" && compassCalState == CAL_RUNNING) {
    compassCalFinish();
  }
  else if (cmd == "compass_invert") {
    compassInverted = !compassInverted;
    compassSaveCalibration();
    Serial.println(String("[BOUSSOLE] Sens ") + (compassInverted ? "inversé" : "normal"));
  }

  // ── ASSIGN ────────────────────────────────────────────────────────
  // Alloue le robot à cet étang sans rien démarrer (positionnement manuel, tests, réglages) —
  // contrairement à "start", aucune précondition sur l'état courant : on doit pouvoir réaffecter
  // le robot à tout moment, y compris en pleine manip sur un autre étang (dont le job en cours
  // est alors proprement arrêté, comme un "stop", avant la réaffectation).
  else if (cmd == "assign") {
    resetRobotJob();
    originLat    = fields["originLat"]["doubleValue"] | 0.0;
    originLng    = fields["originLng"]["doubleValue"] | 0.0;
    originLoaded = (originLat != 0 || originLng != 0);
    Serial.println("[ASSIGN] " + currentPondName);
  }

  // ── MANUAL ────────────────────────────────────────────────────────
  // Mode test : pilotage direct moteur par moteur (déplacement, pompe, malaxeur, montée/descente
  // pompe et sonde bathy), pour vérifier le câblage/fonctionnement sans lancer un vrai cycle de
  // curage. Accessible depuis IDLE/DONE ou en restant en MANUAL (commandes répétées pendant
  // qu'un bouton est maintenu dans l'app) — refusé en pleine manip (MOVING/DESCENDING/PUMPING/
  // ASCENDING) ou pendant un relevé bathymétrique, comme START.
  else if (cmd == "manual" && (robotState == STATE_IDLE || robotState == STATE_DONE || robotState == STATE_MANUAL)
           && bathyState == BATHY_IDLE) {
    robotState     = STATE_MANUAL;
    manualLeft     = atoi(fields["manualLeft"]["integerValue"]  | "0");
    manualRight    = atoi(fields["manualRight"]["integerValue"] | "0");
    manualPumpOn   = (fields["manualPump"]["booleanValue"]  | false);
    manualMixerOn  = (fields["manualMixer"]["booleanValue"] | false);
    manualLiftCmd      = fields["manualLift"]["stringValue"]      | "stop";
    manualBathyLiftCmd  = fields["manualBathyLift"]["stringValue"] | "stop";
    lastManualCmdMs = millis();
  }

  // ── MANUAL_EXIT ───────────────────────────────────────────────────
  else if (cmd == "manual_exit") {
    resetRobotJob();
  }

  // ── BATHY_START ───────────────────────────────────────────────────
  // Relevé bathymétrique — parcourt bathyPath (même format que plannedPath) et mesure la
  // profondeur d'eau/vase à chaque case. Refusé pendant un curage (robotState != STATE_IDLE).
  else if (cmd == "bathy_start" && bathyState == BATHY_IDLE && robotState == STATE_IDLE) {
    originLat    = fields["originLat"]["doubleValue"] | 0.0;
    originLng    = fields["originLng"]["doubleValue"] | 0.0;
    originLoaded = (originLat != 0 || originLng != 0);

    // Même encodage compact "x,y;x,y;..." que plannedPath (voir le commentaire sur START
    // ci-dessus) — pas encore envoyé par l'app actuellement (fonctionnalité sonde bathymétrique
    // pas encore câblée côté UI), mais prêt pour quand elle le sera.
    bathyPath.clear();
    String bathyPathStr = fields["bathyPathCompact"]["stringValue"] | "";
    int bpos = 0;
    while (bpos < (int)bathyPathStr.length()) {
      int sep = bathyPathStr.indexOf(';', bpos);
      String pair = (sep == -1) ? bathyPathStr.substring(bpos) : bathyPathStr.substring(bpos, sep);
      int comma = pair.indexOf(',');
      if (comma > 0) {
        Vec2 p;
        p.x = pair.substring(0, comma).toFloat();
        p.y = pair.substring(comma + 1).toFloat();
        bathyPath.push_back(p);
      }
      if (sep == -1) break;
      bpos = sep + 1;
    }
    p_bathyDescentSpeed = fsNum(fields["bathyDescentSpeed"], 0.05f);
    p_bathyAscentSpeed  = fsNum(fields["bathyAscentSpeed"],  0.08f);

    if (!bathyPath.empty()) {
      bathyCurrentIdx = 0;
      targetPos       = bathyPath[0];
      bathyState      = BATHY_MOVING;
      Serial.println("[BATHY_START] " + String(bathyPath.size()) + " cases");
    }
  }

  // ── BATHY_STOP ────────────────────────────────────────────────────
  else if (cmd == "bathy_stop") {
    bathyMotorStop();
    if (bathyState != BATHY_IDLE) stopAllMotors();
    bathyState      = BATHY_IDLE;
    bathyCurrentIdx = 0;
    bathyDepth      = 0;
    bathyMudFound   = false;
  }
}

// ─────────────────────────────────────────────────────────────────────
// ENVOI TÉLÉMÉTRIE
// ─────────────────────────────────────────────────────────────────────
void sendTelemetry() {
  // Conversion état → string
  const char* robotStateStr;
  switch (robotState) {
    case STATE_MOVING:    robotStateStr = "moving";    break;
    case STATE_DESCENDING:
    case STATE_PUMPING:
    case STATE_ASCENDING: robotStateStr = "pumping";   break;
    case STATE_PAUSED:    robotStateStr = "paused";    break;
    case STATE_DONE:      robotStateStr = "stopped";   break;
    case STATE_MANUAL:    robotStateStr = "manual";    break;
    default:              robotStateStr = "stopped";   break;
  }

  const char* pumpStateStr;
  switch (robotState) {
    case STATE_DESCENDING: pumpStateStr = "descending";        break;
    case STATE_PUMPING:    pumpStateStr = "pumping";           break;
    case STATE_ASCENDING:
      pumpStateStr = pumpFullAscent ? "ascending" : "partial_ascending";
      break;
    default: pumpStateStr = "idle"; break;
  }

  const char* bathyStateStr;
  switch (bathyState) {
    case BATHY_MOVING:     bathyStateStr = "moving";     break;
    case BATHY_DESCENDING: bathyStateStr = "descending"; break;
    case BATHY_ASCENDING:  bathyStateStr = "ascending";  break;
    case BATHY_DONE:       bathyStateStr = "done";       break;
    default:               bathyStateStr = "idle";       break;
  }

  // Fix type lisible
  String fixStr = "Pas de fix";
  if (carrierType == 2)    fixStr = "RTK Fixé";
  else if (carrierType == 1) fixStr = "RTK Flottant";
  else if (fixType >= 3)   fixStr = "GPS 3D";

  // Position envoyée dès qu'il y a un fix, même sans étang alloué (gpsValid exige en plus
  // l'origine d'un étang, nécessaire seulement pour la navigation en coordonnées locales).
  bool    hasFix    = fixType >= 3;
  double  reportLat = hasFix ? gpsLat : 0.0;
  double  reportLng = hasFix ? gpsLng : 0.0;
  float   reportAcc = hasFix ? gpsAccuracy : 0.0f;

  String body = "{\"fields\":{"
    "\"lat\":"           + fsDp(reportLat, 8) + ","
    "\"lng\":"           + fsDp(reportLng, 8) + ","
    "\"x\":"             + fsD(currentPos.x) + ","
    "\"y\":"             + fsD(currentPos.y) + ","
    "\"fixType\":"       + fsI(fixType)      + ","
    "\"satellites\":"    + fsI(gpsSIV)       + ","
    "\"carrierType\":"   + fsI(carrierType)  + ","
    "\"fixLabel\":"      + fsS(fixStr)       + ","
    "\"accuracy\":"      + fsD(reportAcc)    + ","
    "\"robotState\":"    + fsS(robotStateStr) + ","
    "\"pumpState\":"     + fsS(pumpStateStr)  + ","
    "\"mixerOn\":"       + fsB(mixerActive)   + ","
    "\"pumpDepth\":"     + fsD(pumpDepth)     + ","
    "\"pumpTimer\":"     + fsD(pumpTimer)     + ","
    "\"energyWh\":"      + fsD(energyWh)      + ","
    "\"volumePumped\":"  + fsD(volumePumped)  + ","
    "\"miniCyclesDone\":" + fsI(miniCyclesDone) + ","
    "\"currentCellIdx\":" + fsI(currentCellIdx) + ","
    "\"heading\":"       + fsD(currentHeading) + ","
    // Rotation du robot par rapport au tuyau (voir hoseSteer) — absente sans ancre
    + (hoseAnchorSet && hoseNav.havePrev
         ? String(String("\"hoseTwist\":") + fsD(hoseNav.twist) + ","
           + "\"hoseTwistMax\":" + fsD(p_hoseTwistMax) + ","
           + "\"hoseReverse\":" + fsB(hoseNav.reverse && robotState == STATE_MOVING) + ",")
         : String("")) +
    "\"hoseAlarm\":"      + fsB(hoseAlarm) + ","
    "\"propMode\":"       + fsS(propTranslation ? "translation" : "pivot") + ","
    "\"motorMaxPct\":"    + fsD(p_motorMaxPct) + ","
    // motorThrust est en PWM brut (-255..255) — l'app (côté simulation comme réel) attend un
    // pourcentage (-100..100), voir computeInstantPowerBreakdown() dans js/app.js.
    "\"motor0\":"        + fsD(motorThrust[0] / 255.0f * 100.0f) + ","
    "\"motor1\":"        + fsD(motorThrust[1] / 255.0f * 100.0f) + ","
    "\"motor2\":"        + fsD(motorThrust[2] / 255.0f * 100.0f) + ","
    "\"motor3\":"        + fsD(motorThrust[3] / 255.0f * 100.0f) + ","
    "\"simRunning\":"    + fsB(robotState == STATE_MOVING || robotState == STATE_DESCENDING || robotState == STATE_PUMPING || robotState == STATE_ASCENDING) + ","
    "\"bathyState\":"       + fsS(bathyStateStr)         + ","
    "\"bathyCellIdx\":"     + fsI(bathyCurrentIdx)       + ","
    "\"bathyWaterDepth\":"  + fsD(bathyWaterDepth)       + ","
    "\"bathyMudDepth\":"    + fsD(bathyMudDepth)         + ","
    "\"bathyHasAlt\":"      + fsB(bathyHasAlt)           + ","
    "\"bathyBottomAlt\":"   + fsD(bathyBottomAlt)        + ","
    // Niveau d'eau par altitude RTK (voir updateWaterLevel) et correction appliquée à la pompe
    "\"ntripOk\":"          + fsB(ntripReceiving())      + ","
    "\"ntripBase\":"        + fsS(ntripMount)            + ","
    "\"ntripBaseKm\":"      + fsD(ntripBaseKm)           + ","
    "\"ntripBasesNearby\":" + fsI(ntripBasesNearby)      + ","
    "\"gpsAlt\":"           + fsD(gpsAltMSL)             + ","
    "\"gpsVAcc\":"          + fsD(gpsVAcc)               + ","
    "\"waterLevelOk\":"     + fsB(waterLevelFresh())     + ","
    "\"waterSurfaceAlt\":"  + fsD(waterSurfaceAlt)       + ","
    "\"waterAltRef\":"      + fsD(cellTargetsHaveRef ? cellTargetsWaterAltRef : 0) + ","
    "\"pumpDepthShift\":"   + fsD(currentDepthShift())   + ","
    "\"targetsSource\":"    + fsS(targetsSourceStr())    + ","
    "\"pondId\":"        + fsS(currentPondId) + ","
    "\"gpsDetected\":"   + fsB(gpsDetected)   + ","
    // Liaison GPS : âge de la dernière position reçue (-1 = jamais), relances, mode de lecture
    "\"gpsPvtAge\":"     + fsI(lastPvtMs ? (int)((millis() - lastPvtMs) / 1000) : -1) + ","
    "\"gpsReinits\":"    + fsI(gpsReinits)    + ","
    "\"gpsPolling\":"    + fsB(gpsPolling)    + ","
    "\"compassReady\":"  + fsB(compassReady)  + ","
    // Étalonnage boussole (voir compassCalUpdate) : état, couverture du tour, intensité mesurée
    "\"compassCal\":"        + fsS(compassCalState == CAL_RUNNING ? "running" : compassCalState == CAL_DONE ? "done"
                                    : compassCalState == CAL_FAILED ? "failed" : "idle") + ","
    "\"compassCalPct\":"     + fsI(compassCalState == CAL_RUNNING ? compassCalCoveragePct() : 0) + ","
    "\"compassCalibrated\":" + fsB(compassCalibrated) + ","
    "\"compassInverted\":"   + fsB(compassInverted)   + ","
    "\"compassField\":"      + fsD(compassFieldUT)    + ","
    // Diagnostic de liaison réseau — pour voir depuis l'app à quel point d'accès le robot est
    // réellement connecté (utile pour vérifier un routeur 4G fraîchement configuré sans avoir à
    // rouvrir le moniteur série), voir robotPresenceDetailsHTML() dans js/app.js.
    "\"wifiSsid\":"      + fsS(WiFi.SSID())              + ","
    "\"wifiIp\":"        + fsS(WiFi.localIP().toString()) + ","
    "\"wifiRssi\":"      + fsI(WiFi.RSSI())              + ","
    "\"timestamp\":"     + fsI((int)(millis() / 1000)) +
    "}}";

  // Envoi par la tâche réseau (netTask) : loop() n'attend jamais la 4G
  xSemaphoreTake(netMutex, portMAX_DELAY);
  netTelemetryBody = body; netTelemetryPending = true;
  xSemaphoreGive(netMutex);
}

// Puissance instantanée estimée (W), même modèle que computeInstantPowerBreakdown() côté JS —
// la pompe (relais 230V) reste comptée comme active tout au long des mini-cycles d'une case
// (descente → pompage → remontée partielle...), pas seulement pendant STATE_PUMPING, pour les
// mêmes raisons que côté simulation (éviter les coupures courtes et répétées de la pompe).
float computeInstantPowerW() {
  float thrustersW = 0;
  for (int i = 0; i < 4; i++) {
    float frac = min(1.0f, fabsf(motorThrust[i]) / 255.0f);
    thrustersW += POWER_THRUSTER_MAX_W * powf(frac, 1.5f);
  }
  bool pumpActive  = (robotState == STATE_DESCENDING || robotState == STATE_PUMPING || robotState == STATE_ASCENDING)
                   || (robotState == STATE_MANUAL && manualPumpOn);
  bool winchActive = (robotState == STATE_DESCENDING || robotState == STATE_ASCENDING)
                   || (robotState == STATE_MANUAL && manualLiftCmd != "stop");
  bool bathyActive = (bathyState == BATHY_DESCENDING || bathyState == BATHY_ASCENDING)
                   || (robotState == STATE_MANUAL && manualBathyLiftCmd != "stop");
  return thrustersW + (pumpActive ? POWER_PUMP_W : 0) + (winchActive ? POWER_WINCH_W : 0)
       + (bathyActive ? POWER_BATHY_W : 0) + POWER_ELECTRONICS_W;
}

// ─────────────────────────────────────────────────────────────────────
// BOUCLE ROBOT (machine à états)
// ─────────────────────────────────────────────────────────────────────
void robotTick(float dt) {
  float fullDepth, partialDepth;
  currentCellDepths(fullDepth, partialDepth);

  energyWh += computeInstantPowerW() * dt / 3600.0f;
  if (robotState == STATE_PUMPING) volumePumped += (p_pumpFlow / 60.0f) * dt;

  switch (robotState) {

    // ── Pilotage manuel direct (tests) ─────────────────────────────
    // Applique telle quelle la dernière consigne reçue (voir pollCommands()), sans aucune
    // logique de navigation/état autonome — sortie uniquement par "manual_exit" ou "stop".
    case STATE_MANUAL: {
      if (millis() - lastManualCmdMs > MANUAL_TIMEOUT_MS) {
        manualLeft = 0; manualRight = 0;
        manualPumpOn = false; manualMixerOn = false;
        manualLiftCmd = "stop"; manualBathyLiftCmd = "stop";
      }

      // Consignes moteur 1 / moteur 2 calculées par l'app selon la disposition (voir
      // manualPress dans js/app.js), sur ±MAX_PWM — limitées et lissées comme en automatique.
      {
        float um[2] = { constrain(manualLeft / (float)MAX_PWM, -1.0f, 1.0f),
                        constrain(manualRight / (float)MAX_PWM, -1.0f, 1.0f) };
        applyMotorCommands(um);
      }

      if (manualPumpOn) pumpOn(); else pumpOff();
      if (manualMixerOn) mixerOn(); else mixerOff();

      if (manualLiftCmd == "descend")      pumpMotorDescend(PUMP_PWM_DESCENT);
      else if (manualLiftCmd == "ascend")  pumpMotorAscend(PUMP_PWM_ASCENT);
      else                                  pumpMotorStop();

      if (manualBathyLiftCmd == "descend")     bathyMotorDescend(BATHY_PWM_DESCENT);
      else if (manualBathyLiftCmd == "ascend") bathyMotorAscend(BATHY_PWM_ASCENT);
      else                                      bathyMotorStop();
      break;
    }

    // ── Déplacement vers la case cible ────────────────────────────
    case STATE_MOVING: {
      bool arrived = gpsValid && dist2D(currentPos, targetPos) < ARRIVAL_THRESHOLD;
      // Arrivé avant d'avoir reçu les cibles par case (début de chantier) : on attend sur place
      // plutôt que de commencer à pomper avec la profondeur uniforme de repli.
      if (arrived && pendingTargetsJob.length()) { stopAllMotors(); break; }
      controlThrusters();
      if (arrived) {
        stopAllMotors();
        pumpDepth      = 0;
        miniCyclesDone = 0;
        pumpFullAscent = false;
        robotState     = STATE_DESCENDING;
        Serial.println("[ROBOT] Arrivé case " + String(currentCellIdx));
      }
      break;
    }

    // ── Descente pompe dans la vase ────────────────────────────────
    // Moteur descend jusqu'à détection courant (fond) ou profondeur max
    case STATE_DESCENDING: {
      pumpMotorDescend(PUMP_PWM_DESCENT);
      pumpDepth = min(fullDepth, pumpDepth + p_pumpDescentSpeed * dt);

      bool bottomDetected = false;
      if (PUMP_USE_CURRENT_SENSING) {
        bottomDetected = (readPumpCurrent() > PUMP_I_THRESHOLD_DESCENT);
      }
      // Fond atteint : par courant OU par profondeur max
      if (bottomDetected || pumpDepth >= fullDepth - 0.005f) {
        pumpMotorStop();
        // Butée détectée au courant AVANT la profondeur visée : on garde la profondeur
        // réellement atteinte, sinon la remontée partielle serait calculée trop longue.
        if (!bottomDetected) pumpDepth = fullDepth;
        pumpTimer  = 0;
        pumpFullAscent = false;
        pumpOn();
        mixerOn();
        robotState = STATE_PUMPING;
        Serial.println("[POMPE] ON — cycle " + String(miniCyclesDone + 1) + "/" + String(p_miniCycles)
                       + (bottomDetected ? " (courant)" : " (profondeur)"));
      }
      break;
    }

    // ── Pompage ────────────────────────────────────────────────────
    case STATE_PUMPING: {
      pumpTimer += dt;
      if (pumpTimer >= p_pumpTime) {
        // Contrairement à la pompe (qui reste allumée entre deux mini-cycles d'une même case,
        // voir plus bas), le malaxeur s'arrête à CHAQUE remontée, même partielle — il ne fait
        // rien hors de la vase, autant le laisser se reposer/refroidir entre deux passages.
        mixerOff();
        miniCyclesDone++;
        if (miniCyclesDone < p_miniCycles) {
          pumpFullAscent = false;
        } else {
          pumpFullAscent = true;
          miniCyclesDone = 0;
          pumpOff();
          Serial.println("[POMPE] OFF");
        }
        robotState = STATE_ASCENDING;
      }
      break;
    }

    // ── Remontée pompe ─────────────────────────────────────────────
    // Moteur remonte jusqu'à détection courant (haut) ou profondeur cible
    case STATE_ASCENDING: {
      float targetDepth = pumpFullAscent ? 0.0f : partialDepth;
      pumpMotorAscend(PUMP_PWM_ASCENT);
      pumpDepth = max(targetDepth, pumpDepth - p_pumpAscentSpeed * dt);

      bool topDetected = false;
      if (PUMP_USE_CURRENT_SENSING && pumpFullAscent) {
        // Détection haut seulement pour la remontée complète
        topDetected = (readPumpCurrent() > PUMP_I_THRESHOLD_ASCENT);
      }

      if (topDetected || pumpDepth <= targetDepth + 0.005f) {
        pumpMotorStop();
        pumpDepth = targetDepth;
        if (topDetected) Serial.println("[POMPE] Haut détecté (courant)");

        if (pumpFullAscent) {
          currentCellIdx++;
          if (currentCellIdx >= (int)plannedPath.size()) {
            robotState = STATE_DONE;
            stopAllMotors();
            Serial.println("[ROBOT] Parcours terminé !");
          } else {
            targetPos  = plannedPath[currentCellIdx];
            robotState = STATE_MOVING;
          }
        } else {
          pumpTimer  = 0;
          robotState = STATE_DESCENDING;
        }
      }
      break;
    }

    default:
      break;
  }
}

// ─────────────────────────────────────────────────────────────────────
// BOUCLE SONDE BATHYMÉTRIQUE — exclusif du curage (voir bathyState plus haut)
// ─────────────────────────────────────────────────────────────────────
// Descente en deux temps : d'abord jusqu'à l'interface eau/vase (courant modéré, on note
// bathyWaterDepth), puis jusqu'au fond dur (courant max, on note bathyMudDepth = distance
// parcourue depuis l'interface). Sécurité de profondeur max en dur si les seuils de courant
// ne se déclenchent jamais (capteur en panne, plaque coincée...).
#define BATHY_MAX_DEPTH_SAFETY 6.0f

void bathyTick(float dt) {
  energyWh += computeInstantPowerW() * dt / 3600.0f;

  switch (bathyState) {

    case BATHY_MOVING: {
      controlThrusters();
      if (gpsValid && dist2D(currentPos, targetPos) < ARRIVAL_THRESHOLD) {
        stopAllMotors();
        bathyDepth      = 0;
        bathyMudFound   = false;
        bathyWaterDepth = 0;
        bathyMudDepth   = 0;
        bathyHasAlt     = false;
        bathyBottomAlt  = 0;
        bathyState      = BATHY_DESCENDING;
        Serial.println("[BATHY] Arrivé case " + String(bathyCurrentIdx));
      }
      break;
    }

    case BATHY_DESCENDING: {
      bathyMotorDescend(BATHY_PWM_DESCENT);
      bathyDepth += p_bathyDescentSpeed * dt;
      int current = readBathyCurrent();

      if (!bathyMudFound && current > BATHY_I_THRESHOLD_MUD) {
        bathyMudFound   = true;
        bathyWaterDepth = bathyDepth;
        Serial.println("[BATHY] Interface eau/vase à " + String(bathyDepth, 2) + "m");
      }

      bool bottomDetected = bathyMudFound && (current > BATHY_I_THRESHOLD_BOTTOM);
      if (bottomDetected || bathyDepth >= BATHY_MAX_DEPTH_SAFETY) {
        bathyMotorStop();
        if (!bathyMudFound) bathyWaterDepth = bathyDepth; // pas de vase détectée — fond dur direct
        bathyMudDepth = max(0.0f, bathyDepth - bathyWaterDepth);
        // Altitude du fond dur : repère fixe (on retire la vase, jamais le fond dur), qui permet
        // ensuite de recalculer les profondeurs quel que soit le niveau d'eau du jour.
        bathyHasAlt    = waterLevelFresh();
        bathyBottomAlt = bathyHasAlt ? waterSurfaceAlt - bathyDepth : 0;
        Serial.println("[BATHY] Fond dur — eau=" + String(bathyWaterDepth, 2) + "m vase=" + String(bathyMudDepth, 2) + "m"
                       + (bathyHasAlt ? " alt. fond=" + String(bathyBottomAlt, 3) + "m" : " (sans altitude)"));
        bathyState = BATHY_ASCENDING;
      }
      break;
    }

    case BATHY_ASCENDING: {
      bathyMotorAscend(BATHY_PWM_ASCENT);
      bathyDepth = max(0.0f, bathyDepth - p_bathyAscentSpeed * dt);
      if (bathyDepth <= 0.005f) {
        bathyMotorStop();
        bathyDepth = 0;
        bathyCurrentIdx++;
        if (bathyCurrentIdx >= (int)bathyPath.size()) {
          bathyState = BATHY_DONE;
          stopAllMotors();
          Serial.println("[BATHY] Relevé terminé !");
        } else {
          targetPos  = bathyPath[bathyCurrentIdx];
          bathyState = BATHY_MOVING;
        }
      }
      break;
    }

    default:
      break;
  }
}

// ─────────────────────────────────────────────────────────────────────
// SETUP
// ─────────────────────────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  Serial.println("\n=== AquaBot ESP32 ===");

  motorSetup();
  motorLayoutLoad();

  // WiFi
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("[WiFi] Connexion");
  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 30) {
    delay(500);
    Serial.print(".");
    attempts++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println(" OK — IP: " + WiFi.localIP().toString());
  } else {
    Serial.println(" ECHEC — vérifier SSID/mot de passe");
  }

  // GPS ZED-F9P + boussole (bus I2C partagé)
  Wire.begin(GPS_SDA, GPS_SCL);
  i2cScan();
  oledSetup();
  gpsDetected = gpsConfigure();
  compassSetup();
  compassLoadCalibration();
  Serial.println(compassReady ? "[BOUSSOLE] MMC5603 prête"
                               : "[BOUSSOLE] MMC5603 non détectée — vérifier câblage I2C");

  // Tâche réseau (Firestore) sur l'autre cœur — voir netTask
  netStart();

  // NTRIP Centipède
  connectNTRIP();

  lastTick = millis();
  Serial.println("[INIT] Prêt — en attente de commandes Firebase");
}

// ─────────────────────────────────────────────────────────────────────
// LOOP
// ─────────────────────────────────────────────────────────────────────
void loop() {
  unsigned long now = millis();
  float dt = constrain((now - lastTick) / 1000.0f, 0.0f, 0.2f);
  lastTick = now;

  // Pouls de la boucle — pour vérifier qu'elle tourne à la vitesse attendue et repérer un
  // éventuel blocage long dans une des étapes ci-dessous (GPS/boussole/NTRIP notamment).
  // Pouls de la boucle de pilotage : nombre de tours par seconde (doit rester élevé, des dizaines
  // au moins, maintenant que le réseau ne la bloque plus — voir netTask).
  static unsigned long lastHeartbeat = 0, loopCount = 0;
  loopCount++;
  if (now - lastHeartbeat >= 10000) {
    Serial.println("[LOOP] " + String(loopCount * 1000UL / max(1UL, now - lastHeartbeat)) + " tours/s");
    lastHeartbeat = now;
    loopCount = 0;
  }
  // État du GPS toutes les 10 s — pour suivre l'acquisition (satellites, puis fix, puis RTK).
  static unsigned long lastGpsLog = 0;
  if (gpsDetected && now - lastGpsLog >= 10000) {
    lastGpsLog = now;
    const char* f = carrierType == 2 ? "RTK fixé" : carrierType == 1 ? "RTK flottant" : fixType >= 3 ? "GPS 3D" : "pas de fix";
    Serial.println("[GPS] " + String(f) + " — " + String(gpsSIV) + " satellites"
                   + (fixType >= 3 ? String(" — précision ") + String(gpsAccuracy, 3) + " m — " + String(gpsLat, 8) + ", " + String(gpsLng, 8)
                                  : String(""))
                   + " — positions reçues : " + String(gpsPvtCount)
                   + (lastPvtMs ? String(" (dernière il y a ") + String((now - lastPvtMs) / 1000) + " s)" : String(" (aucune)")));
  }

  // Corrections RTK → GPS
  handleNTRIP();

  // Lecture position GPS + cap boussole
  readGPS();
  gpsWatchdog();
  compassRetry();
  readCompass();
  hoseTrackTwist();

  // Boucle robot
  if (robotState != STATE_IDLE && robotState != STATE_PAUSED && robotState != STATE_DONE) {
    robotTick(dt);
  }

  // Boucle sonde bathymétrique — exclusive du curage (voir bathyState)
  if (bathyState != BATHY_IDLE && bathyState != BATHY_DONE) {
    bathyTick(dt);
  }

  // Commandes / cibles reçues par la tâche réseau (netTask) — traitées ici, sans attendre
  {
    String cmdRaw, tgtRaw; bool haveCmd = false, haveTgt = false;
    xSemaphoreTake(netMutex, portMAX_DELAY);
    if (netCmdReady)     { cmdRaw = netCmdRaw;     netCmdReady = false;     haveCmd = true; }
    if (netTargetsReady) { tgtRaw = netTargetsRaw; netTargetsReady = false; haveTgt = true; }
    xSemaphoreGive(netMutex);
    if (haveCmd) handleCommandRaw(cmdRaw);
    if (haveTgt && pendingTargetsJob.length()) handleTargetsRaw(tgtRaw);
  }
  if (now - lastCommandPoll >= COMMAND_POLL_MS) {
    lastCommandPoll = now;
    if (WiFi.status() != WL_CONNECTED) { Serial.println("[WiFi] non connecté — reconnexion"); WiFi.reconnect(); }
    else if (pendingTargetsJob.length() && !netTargetsWanted) netTargetsWanted = true;
  }

  // Envoi télémétrie
  if (now - lastTelemetry >= TELEMETRY_INTERVAL_MS) {
    lastTelemetry = now;
    if (WiFi.status() == WL_CONNECTED) sendTelemetry();
  }

  // Rafraîchissement écran OLED
  if (now - lastOledRefresh >= OLED_REFRESH_MS) {
    lastOledRefresh = now;
    oledUpdate();
  }
}
