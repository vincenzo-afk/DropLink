/**
 * i18n.js
 * -------
 * Interface translations (Spanish, French, German, Hindi). The page is
 * written in English; this file swaps known interface strings in text and in
 * placeholder / aria-label / title attributes, including text added later
 * (watched with a MutationObserver). Anything people type, such as chat
 * messages and names, is marked translate="no" and never touched.
 */
(function (root) {
  const LANGS = ['es', 'fr', 'de', 'hi'];
  // [English, Spanish, French, German, Hindi]
  const ROWS = [
    ['Leave room', 'Salir de la sala', 'Quitter la salle', 'Raum verlassen', 'कमरा छोड़ें'],
    ['Privacy', 'Privacidad', 'Confidentialité', 'Datenschutz', 'गोपनीयता'],
    ['Network', 'Red', 'Réseau', 'Netzwerk', 'नेटवर्क'],
    ['Settings', 'Ajustes', 'Paramètres', 'Einstellungen', 'सेटिंग्स'],
    ['Install app', 'Instalar app', "Installer l'app", 'App installieren', 'ऐप इंस्टॉल करें'],
    ['Skip to chat', 'Ir al chat', 'Aller au chat', 'Zum Chat springen', 'चैट पर जाएँ'],
    ['Skip to files', 'Ir a los archivos', 'Aller aux fichiers', 'Zu den Dateien springen', 'फ़ाइलों पर जाएँ'],
    ['Room code', 'Código de sala', 'Code de la salle', 'Raumcode', 'कमरा कोड'],
    ['Connecting…', 'Conectando…', 'Connexion…', 'Verbinde…', 'कनेक्ट हो रहा है…'],
    ['Connected', 'Conectado', 'Connecté', 'Verbunden', 'कनेक्टेड'],
    ['Reconnecting…', 'Reconectando…', 'Reconnexion…', 'Neu verbinden…', 'फिर से कनेक्ट हो रहा है…'],
    ['In this room', 'En esta sala', 'Dans cette salle', 'In diesem Raum', 'इस कमरे में'],
    ['Invite', 'Invitar', 'Inviter', 'Einladen', 'आमंत्रित करें'],
    ['Link expires after', 'El enlace caduca tras', 'Le lien expire après', 'Link läuft ab nach', 'लिंक की समय-सीमा'],
    ['10 minutes', '10 minutos', '10 minutes', '10 Minuten', '10 मिनट'],
    ['1 hour', '1 hora', '1 heure', '1 Stunde', '1 घंटा'],
    ['24 hours', '24 horas', '24 heures', '24 Stunden', '24 घंटे'],
    ['One-time link', 'Enlace de un solo uso', 'Lien à usage unique', 'Einmal-Link', 'एक बार का लिंक'],
    ['Temporary guest', 'Invitado temporal', 'Invité temporaire', 'Vorübergehender Gast', 'अस्थायी अतिथि'],
    ['Copy link', 'Copiar enlace', 'Copier le lien', 'Link kopieren', 'लिंक कॉपी करें'],
    ['New link', 'Nuevo enlace', 'Nouveau lien', 'Neuer Link', 'नया लिंक'],
    ['Download QR', 'Descargar QR', 'Télécharger le QR', 'QR herunterladen', 'QR डाउनलोड करें'],
    ['Room controls', 'Controles de la sala', 'Contrôles de la salle', 'Raumsteuerung', 'कमरा नियंत्रण'],
    ['Lock room', 'Bloquear sala', 'Verrouiller la salle', 'Raum sperren', 'कमरा लॉक करें'],
    ['Approve new devices', 'Aprobar dispositivos nuevos', 'Approuver les nouveaux appareils', 'Neue Geräte bestätigen', 'नए डिवाइस स्वीकृत करें'],
    ['Allow chat', 'Permitir chat', 'Autoriser le chat', 'Chat erlauben', 'चैट की अनुमति दें'],
    ['Maximum people', 'Máximo de personas', 'Nombre maximal de personnes', 'Höchstzahl an Personen', 'अधिकतम लोग'],
    ['Room closes', 'La sala se cierra', 'La salle se ferme', 'Raum schließt', 'कमरा बंद होगा'],
    ['when everyone leaves', 'cuando todos se vayan', 'quand tout le monde part', 'wenn alle gehen', 'जब सब चले जाएँ'],
    ['Rotate keys', 'Rotar claves', 'Renouveler les clés', 'Schlüssel erneuern', 'कुंजियाँ बदलें'],
    ['Destroy room', 'Destruir sala', 'Détruire la salle', 'Raum zerstören', 'कमरा नष्ट करें'],
    ['Open another room in a new tab', 'Abrir otra sala en una pestaña nueva', 'Ouvrir une autre salle dans un nouvel onglet', 'Weiteren Raum in neuem Tab öffnen', 'नए टैब में दूसरा कमरा खोलें'],
    ['Hide file names and photo metadata', 'Ocultar nombres de archivo y metadatos de fotos', 'Masquer les noms de fichiers et les métadonnées des photos', 'Dateinamen und Foto-Metadaten verbergen', 'फ़ाइल नाम और फ़ोटो मेटाडेटा छिपाएँ'],
    ['Clear copied links after 60s', 'Borrar enlaces copiados tras 60 s', 'Effacer les liens copiés après 60 s', 'Kopierte Links nach 60 s löschen', '60 सेकंड बाद कॉपी किए लिंक हटाएँ'],
    ['Drop files or folders anywhere, or paste', 'Suelta archivos o carpetas en cualquier lugar, o pega', "Déposez des fichiers ou dossiers n'importe où, ou collez", 'Dateien oder Ordner irgendwo ablegen oder einfügen', 'फ़ाइलें या फ़ोल्डर कहीं भी छोड़ें, या पेस्ट करें'],
    ['Sent directly to everyone in the room, never stored', 'Enviado directamente a todos en la sala, nunca almacenado', 'Envoyé directement à tous dans la salle, jamais stocké', 'Direkt an alle im Raum gesendet, nie gespeichert', 'कमरे में सभी को सीधे भेजा जाता है, कभी संग्रहीत नहीं'],
    ['Choose files', 'Elegir archivos', 'Choisir des fichiers', 'Dateien wählen', 'फ़ाइलें चुनें'],
    ['Choose folder', 'Elegir carpeta', 'Choisir un dossier', 'Ordner wählen', 'फ़ोल्डर चुनें'],
    ['Review before sending', 'Revisar antes de enviar', "Vérifier avant l'envoi", 'Vor dem Senden prüfen', 'भेजने से पहले देखें'],
    ['Cancel', 'Cancelar', 'Annuler', 'Abbrechen', 'रद्द करें'],
    ['Send', 'Enviar', 'Envoyer', 'Senden', 'भेजें'],
    ['Remove', 'Quitar', 'Retirer', 'Entfernen', 'हटाएँ'],
    ['Remove metadata', 'Quitar metadatos', 'Retirer les métadonnées', 'Metadaten entfernen', 'मेटाडेटा हटाएँ'],
    ['Incoming', 'Entrantes', 'Entrants', 'Eingehend', 'आने वाली'],
    ['Outgoing', 'Salientes', 'Sortants', 'Ausgehend', 'जाने वाली'],
    ['Received', 'Recibidos', 'Reçus', 'Empfangen', 'प्राप्त'],
    ['Auto-accept', 'Aceptar automáticamente', 'Accepter automatiquement', 'Automatisch annehmen', 'स्वतः स्वीकार'],
    ['Pause incoming', 'Pausar entrantes', 'Suspendre les entrants', 'Eingehende pausieren', 'आने वाली रोकें'],
    ['Accept all', 'Aceptar todo', 'Tout accepter', 'Alle annehmen', 'सभी स्वीकारें'],
    ['Pause all', 'Pausar todo', 'Tout suspendre', 'Alle pausieren', 'सभी रोकें'],
    ['Resume all', 'Reanudar todo', 'Tout reprendre', 'Alle fortsetzen', 'सभी फिर शुरू करें'],
    ['Accept', 'Aceptar', 'Accepter', 'Annehmen', 'स्वीकारें'],
    ['Reject', 'Rechazar', 'Refuser', 'Ablehnen', 'अस्वीकारें'],
    ['Pause', 'Pausar', 'Suspendre', 'Pausieren', 'रोकें'],
    ['Resume', 'Reanudar', 'Reprendre', 'Fortsetzen', 'फिर शुरू करें'],
    ['Prioritize', 'Priorizar', 'Prioriser', 'Vorziehen', 'प्राथमिकता दें'],
    ['Download', 'Descargar', 'Télécharger', 'Herunterladen', 'डाउनलोड'],
    ['Download all', 'Descargar todo', 'Tout télécharger', 'Alle herunterladen', 'सभी डाउनलोड करें'],
    ['Download .zip', 'Descargar .zip', 'Télécharger le .zip', '.zip herunterladen', '.zip डाउनलोड करें'],
    ['Preview', 'Vista previa', 'Aperçu', 'Vorschau', 'पूर्वावलोकन'],
    ['Share', 'Compartir', 'Partager', 'Teilen', 'साझा करें'],
    ['Save to folder…', 'Guardar en carpeta…', 'Enregistrer dans un dossier…', 'In Ordner speichern…', 'फ़ोल्डर में सहेजें…'],
    ['Keep', 'Conservar', 'Garder', 'Behalten', 'रखें'],
    ['until I leave', 'hasta que me vaya', "jusqu'à mon départ", 'bis ich gehe', 'जब तक मैं न जाऊँ'],
    ['Transfer history', 'Historial de transferencias', 'Historique des transferts', 'Übertragungsverlauf', 'ट्रांसफ़र इतिहास'],
    ['(this session only)', '(solo esta sesión)', '(cette session uniquement)', '(nur diese Sitzung)', '(केवल यह सत्र)'],
    ['Waiting for approval', 'Esperando aprobación', "En attente d'approbation", 'Wartet auf Zustimmung', 'स्वीकृति की प्रतीक्षा'],
    ['Wants to send you this', 'Quiere enviarte esto', 'Veut vous envoyer ceci', 'Möchte dir das senden', 'आपको यह भेजना चाहते हैं'],
    ['Paused', 'En pausa', 'Suspendu', 'Pausiert', 'रुका हुआ'],
    ['Preparing…', 'Preparando…', 'Préparation…', 'Vorbereiten…', 'तैयार हो रहा है…'],
    ['Waiting for connection', 'Esperando conexión', 'En attente de connexion', 'Wartet auf Verbindung', 'कनेक्शन की प्रतीक्षा'],
    ['Verifying…', 'Verificando…', 'Vérification…', 'Prüfe…', 'सत्यापित हो रहा है…'],
    ['Done · verified', 'Hecho · verificado', 'Terminé · vérifié', 'Fertig · geprüft', 'पूर्ण · सत्यापित'],
    ['Rejected', 'Rechazado', 'Refusé', 'Abgelehnt', 'अस्वीकृत'],
    ['Cancelled', 'Cancelado', 'Annulé', 'Abgebrochen', 'रद्द'],
    ['Failed', 'Fallido', 'Échec', 'Fehlgeschlagen', 'विफल'],
    ['Chat', 'Chat', 'Chat', 'Chat', 'चैट'],
    ['Files', 'Archivos', 'Fichiers', 'Dateien', 'फ़ाइलें'],
    ['People', 'Personas', 'Personnes', 'Personen', 'लोग'],
    ['Start call', 'Iniciar llamada', 'Démarrer un appel', 'Anruf starten', 'कॉल शुरू करें'],
    ['Leave call', 'Salir de la llamada', "Quitter l'appel", 'Anruf verlassen', 'कॉल छोड़ें'],
    ['Mute', 'Silenciar', 'Couper le micro', 'Stummschalten', 'म्यूट करें'],
    ['Unmute', 'Activar micrófono', 'Réactiver le micro', 'Stummschaltung aufheben', 'अनम्यूट करें'],
    ['Share screen', 'Compartir pantalla', "Partager l'écran", 'Bildschirm teilen', 'स्क्रीन साझा करें'],
    ['Stop sharing', 'Dejar de compartir', 'Arrêter le partage', 'Teilen beenden', 'साझा करना बंद करें'],
    ['Full screen', 'Pantalla completa', 'Plein écran', 'Vollbild', 'पूर्ण स्क्रीन'],
    ['Voice', 'Voz', 'Vocal', 'Sprache', 'आवाज़'],
    ['Search messages', 'Buscar mensajes', 'Rechercher des messages', 'Nachrichten suchen', 'संदेश खोजें'],
    ['Disappear', 'Desaparecer', 'Disparaître', 'Verschwinden', 'गायब हों'],
    ['never', 'nunca', 'jamais', 'nie', 'कभी नहीं'],
    ['1 minute', '1 minuto', '1 minute', '1 Minute', '1 मिनट'],
    ['React', 'Reaccionar', 'Réagir', 'Reagieren', 'प्रतिक्रिया'],
    ['Reply', 'Responder', 'Répondre', 'Antworten', 'जवाब दें'],
    ['Edit', 'Editar', 'Modifier', 'Bearbeiten', 'संपादित करें'],
    ['Delete', 'Eliminar', 'Supprimer', 'Löschen', 'हटाएँ'],
    ['edited', 'editado', 'modifié', 'bearbeitet', 'संपादित'],
    ['Message deleted', 'Mensaje eliminado', 'Message supprimé', 'Nachricht gelöscht', 'संदेश हटाया गया'],
    ['Editing your message', 'Editando tu mensaje', 'Modification de votre message', 'Nachricht wird bearbeitet', 'आपका संदेश संपादित हो रहा है'],
    ['Message', 'Mensaje', 'Message', 'Nachricht', 'संदेश'],
    ['Message this room…', 'Escribe a la sala…', 'Écrire à la salle…', 'Nachricht an den Raum…', 'कमरे को संदेश…'],
    ['Chat is turned off', 'El chat está desactivado', 'Le chat est désactivé', 'Chat ist ausgeschaltet', 'चैट बंद है'],
    ['No one is connected yet.', 'Aún no hay nadie conectado.', "Personne n'est encore connecté.", 'Noch niemand verbunden.', 'अभी कोई कनेक्ट नहीं है।'],
    ['Privacy dashboard', 'Panel de privacidad', 'Tableau de bord de confidentialité', 'Datenschutz-Übersicht', 'गोपनीयता डैशबोर्ड'],
    ['Connection diagnostics', 'Diagnóstico de conexión', 'Diagnostic de connexion', 'Verbindungsdiagnose', 'कनेक्शन निदान'],
    ['Test this network', 'Probar esta red', 'Tester ce réseau', 'Dieses Netzwerk testen', 'यह नेटवर्क जाँचें'],
    ['Keyboard shortcuts', 'Atajos de teclado', 'Raccourcis clavier', 'Tastenkürzel', 'कीबोर्ड शॉर्टकट'],
    ['Close', 'Cerrar', 'Fermer', 'Schließen', 'बंद करें'],
    ['Language and appearance', 'Idioma y apariencia', 'Langue et apparence', 'Sprache und Aussehen', 'भाषा और रूप'],
    ['Language', 'Idioma', 'Langue', 'Sprache', 'भाषा'],
    ['Browser default', 'Predeterminado del navegador', 'Langue du navigateur', 'Browser-Standard', 'ब्राउज़र डिफ़ॉल्ट'],
    ['Accent colour', 'Color de acento', "Couleur d'accent", 'Akzentfarbe', 'मुख्य रंग'],
    ['Density', 'Densidad', 'Densité', 'Dichte', 'घनत्व'],
    ['Comfortable', 'Cómoda', 'Confortable', 'Bequem', 'आरामदायक'],
    ['Compact', 'Compacta', 'Compacte', 'Kompakt', 'संक्षिप्त'],
    ['Text size', 'Tamaño del texto', 'Taille du texte', 'Textgröße', 'पाठ का आकार'],
    ['Normal', 'Normal', 'Normale', 'Normal', 'सामान्य'],
    ['Large', 'Grande', 'Grande', 'Groß', 'बड़ा'],
    ['Notifications and sounds', 'Notificaciones y sonidos', 'Notifications et sons', 'Benachrichtigungen und Töne', 'सूचनाएँ और ध्वनियाँ'],
    ['Event', 'Evento', 'Événement', 'Ereignis', 'घटना'],
    ['Sound', 'Sonido', 'Son', 'Ton', 'ध्वनि'],
    ['Desktop', 'Escritorio', 'Bureau', 'Desktop', 'डेस्कटॉप'],
    ['New messages', 'Mensajes nuevos', 'Nouveaux messages', 'Neue Nachrichten', 'नए संदेश'],
    ['Incoming files', 'Archivos entrantes', 'Fichiers entrants', 'Eingehende Dateien', 'आने वाली फ़ाइलें'],
    ['Finished transfers', 'Transferencias terminadas', 'Transferts terminés', 'Abgeschlossene Übertragungen', 'पूर्ण ट्रांसफ़र'],
    ['People joining', 'Personas que se unen', 'Arrivées', 'Neue Teilnehmer', 'शामिल होने वाले लोग'],
    ['Calls', 'Llamadas', 'Appels', 'Anrufe', 'कॉल'],
    ['Volume', 'Volumen', 'Volume', 'Lautstärke', 'आवाज़ स्तर'],
    ['Allow desktop notifications', 'Permitir notificaciones de escritorio', 'Autoriser les notifications', 'Desktop-Benachrichtigungen erlauben', 'डेस्कटॉप सूचनाओं की अनुमति दें'],
    ['Test sound', 'Probar sonido', 'Tester le son', 'Ton testen', 'ध्वनि जाँचें'],
    ['Transfers', 'Transferencias', 'Transferts', 'Übertragungen', 'ट्रांसफ़र'],
    ['People', 'Personas', 'Personnes', 'Personen', 'लोग'],
    ['What leaves this browser', 'Qué sale de este navegador', 'Ce qui quitte ce navigateur', 'Was diesen Browser verlässt', 'इस ब्राउज़र से क्या बाहर जाता है'],
    ['Network requests on this page', 'Solicitudes de red en esta página', 'Requêtes réseau sur cette page', 'Netzwerkanfragen auf dieser Seite', 'इस पेज के नेटवर्क अनुरोध'],
    ['Stored on this device', 'Guardado en este dispositivo', 'Stocké sur cet appareil', 'Auf diesem Gerät gespeichert', 'इस डिवाइस पर संग्रहीत'],
    ['Clear temporary files (all tabs)', 'Borrar archivos temporales (todas las pestañas)', 'Effacer les fichiers temporaires (tous les onglets)', 'Temporäre Dateien löschen (alle Tabs)', 'अस्थायी फ़ाइलें हटाएँ (सभी टैब)'],
    ['Forget saved name and settings', 'Olvidar nombre y ajustes guardados', 'Oublier le nom et les paramètres', 'Gespeicherten Namen und Einstellungen vergessen', 'सहेजा नाम और सेटिंग्स भूलें'],
    ['Clear offline cache', 'Borrar caché sin conexión', 'Effacer le cache hors ligne', 'Offline-Cache löschen', 'ऑफ़लाइन कैश हटाएँ'],
    ['Verify', 'Verificar', 'Vérifier', 'Prüfen', 'सत्यापित करें'],
    ['Verified', 'Verificado', 'Vérifié', 'Geprüft', 'सत्यापित'],
    ['They match', 'Coinciden', 'Ils correspondent', 'Sie stimmen überein', 'ये मेल खाते हैं'],
    ['Manage', 'Gestionar', 'Gérer', 'Verwalten', 'प्रबंधित करें'],
    ['Kick', 'Expulsar', 'Expulser', 'Entfernen', 'निकालें'],
    ['Block', 'Bloquear', 'Bloquer', 'Sperren', 'ब्लॉक करें'],
    ['Send files', 'Enviar archivos', 'Envoyer des fichiers', 'Dateien senden', 'फ़ाइलें भेजें'],
    ['owner', 'propietario', 'propriétaire', 'Besitzer', 'मालिक'],
    ['guest', 'invitado', 'invité', 'Gast', 'अतिथि'],
    ['in call', 'en llamada', 'en appel', 'im Anruf', 'कॉल में'],
    ['Create room', 'Crear sala', 'Créer une salle', 'Raum erstellen', 'कमरा बनाएँ'],
    ['Join room', 'Unirse a una sala', 'Rejoindre une salle', 'Raum beitreten', 'कमरे में शामिल हों'],
    ['Your name', 'Tu nombre', 'Votre nom', 'Dein Name', 'आपका नाम'],
  ];
  const TEMPLATES = [
    [/^(.+) is typing…$/, ['$1 está escribiendo…', '$1 écrit…', '$1 schreibt…', '$1 टाइप कर रहे हैं…']],
    [/^Join call \((\d+)\)$/, ['Unirse a la llamada ($1)', "Rejoindre l'appel ($1)", 'Anruf beitreten ($1)', 'कॉल में शामिल हों ($1)']],
    [/^Send (\d+) files$/, ['Enviar $1 archivos', 'Envoyer $1 fichiers', '$1 Dateien senden', '$1 फ़ाइलें भेजें']],
    [/^(\d+) match(es)?$/, ['$1 coincidencias', '$1 résultats', '$1 Treffer', '$1 मिलान']],
    [/^(.+) connected securely$/, ['$1 se conectó de forma segura', '$1 est connecté de façon sécurisée', '$1 ist sicher verbunden', '$1 सुरक्षित रूप से जुड़े']],
    [/^Received "(.+)"$/, ['Recibido "$1"', 'Reçu « $1 »', '„$1“ empfangen', '"$1" प्राप्त हुआ']],
  ];
  const ATTRIBUTES = ['placeholder', 'aria-label', 'title'];

  let lang = null;
  let index = -1;
  let dictionary = null;

  function pick() {
    const chosen = root.DropLinkSettings?.get('lang') || (navigator.language || 'en').slice(0, 2).toLowerCase();
    return LANGS.includes(chosen) ? chosen : 'en';
  }

  function translate(text) {
    const trimmed = text.trim();
    if (!trimmed || index < 0) return null;
    const hit = dictionary.get(trimmed);
    let out = hit;
    if (!out) {
      const template = TEMPLATES.find(([pattern]) => pattern.test(trimmed));
      if (!template) return null;
      out = trimmed.replace(template[0], template[1][index]);
    }
    return text.replace(trimmed, out);
  }

  const skip = (node) => {
    const element = node.nodeType === 1 ? node : node.parentElement;
    return !element || Boolean(element.closest('[translate="no"], script, style, code, pre, .chat-bubble__body, .user-item__name, .transfer-row__name, .received-item__name'));
  };

  function translateTree(rootNode) {
    if (index < 0 || !rootNode) return;
    if (rootNode.nodeType === 3) {
      if (!skip(rootNode)) {
        const next = translate(rootNode.nodeValue);
        if (next && next !== rootNode.nodeValue) rootNode.nodeValue = next;
      }
      return;
    }
    if (rootNode.nodeType !== 1 || skip(rootNode)) return;
    const elements = [rootNode, ...rootNode.querySelectorAll('*')];
    elements.forEach((element) => {
      if (skip(element)) return;
      ATTRIBUTES.forEach((name) => {
        const value = element.getAttribute(name);
        const next = value && translate(value);
        if (next && next !== value) element.setAttribute(name, next);
      });
      element.childNodes.forEach((child) => child.nodeType === 3 && translateTree(child));
    });
  }

  function apply() {
    lang = pick();
    index = LANGS.indexOf(lang);
    document.documentElement.lang = lang;
    if (index < 0) return;
    dictionary = new Map(ROWS.map((row) => [row[0], row[index + 1]]));
    translateTree(document.body);
  }

  const observer = new MutationObserver((records) => {
    if (index < 0) return;
    records.forEach((record) => {
      if (record.type === 'characterData') translateTree(record.target);
      else if (record.type === 'attributes') translateTree(record.target);
      else record.addedNodes.forEach(translateTree);
    });
  });

  function start() {
    apply();
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES });
    // Switching language back to English needs the original strings: reload.
    root.DropLinkSettings?.on('lang', () => location.reload());
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  root.DropLinkI18n = { translate: (text) => translate(text) || text, languages: ['en', ...LANGS], current: () => lang };
})(window);
