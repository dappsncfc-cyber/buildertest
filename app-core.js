(function (global) {
  'use strict';

      var STORAGE_KEY = 'whb_client_portal_mvp_v2';
      var FIREBASE_CONFIG_KEY = 'whb_firebase_config_v1';

      // Replace these placeholder values with your Firebase Web App config for production,
      // or paste your config directly in the "Firebase" Setup modal in the portal UI.
      var DEFAULT_FIREBASE_CONFIG = {
        apiKey: 'YOUR_API_KEY',
        authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
        projectId: 'YOUR_PROJECT_ID',
        storageBucket: 'YOUR_PROJECT_ID.appspot.com',
        messagingSenderId: 'YOUR_SENDER_ID',
        appId: 'YOUR_APP_ID'
      };

      var FIREBASE_VAPID_KEY_STORAGE = 'whb_firebase_vapid_v1';
      var DEFAULT_VAPID_KEY = '';

      var PROFILES_STORAGE_KEY = 'whb_profiles_mvp_v1';
      var OWNER_EMAILS = ['chris@olivetreeinteriors.co.uk'];
      var OWNER_DEMO_PIN = '2026';

      var firebaseState = {
        configured: false,
        connected: false,
        db: null,
        auth: null,
        messaging: null,
        swRegistration: null,
        fcmToken: null,
        user: null,
        userRole: null,
        authMode: 'signin',
        unsubscribeProjects: null,
        unsubscribeNotifications: null,
        unsubscribeProfiles: null,
        sessionStartedAt: Date.now()
      };

      function getDefaultProfiles() {
        return {
          builders: [
            {
              id: 'bld-1',
              name: 'Chris (Owner)',
              title: 'Company Director & Owner',
              email: 'chris@olivetreeinteriors.co.uk',
              phone: '07700 900100',
              trade: 'Project Oversight & Contracts',
              status: 'Active'
            },
            {
              id: 'bld-2',
              name: 'Sam Reed',
              title: 'Site Manager',
              email: 'sam@olivetreeinteriors.co.uk',
              phone: '07700 900123',
              trade: 'General Build, Groundworks & Steels',
              status: 'Active'
            }
          ],
          clients: [
            {
              id: 'cli-1',
              name: 'Sarah & Tom Jenkins',
              email: 'jenkins.home@example.co.uk',
              phone: '07700 900456',
              projectId: 'proj-1',
              address: '14 Station Road, NR27 9DS',
              status: 'Active'
            },
            {
              id: 'cli-2',
              name: 'Eleanor Vance',
              email: 'eleanor.vance@example.co.uk',
              phone: '07700 900789',
              projectId: 'proj-2',
              address: '8 Coastguard Cottages, NR27 9BU',
              status: 'Active'
            }
          ]
        };
      }

      var profiles = getDefaultProfiles();

      // Crisp inline SVG fallback so no broken image icon can ever appear
      var FALLBACK_IMAGE_URI = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">' +
          '<rect width="800" height="500" fill="#0F172A"/>' +
          '<rect x="24" y="24" width="752" height="452" rx="16" fill="#1E293B" stroke="#D97706" stroke-width="2"/>' +
          '<text x="400" y="235" fill="#F8FAFC" font-family="sans-serif" font-size="22" font-weight="bold" text-anchor="middle">OLIVE TREE INTERIORS</text>' +
          '<text x="400" y="270" fill="#FBBF24" font-family="sans-serif" font-size="14" text-anchor="middle">North Norfolk Site Progress Photograph</text>' +
        '</svg>'
      );

      var VERIFIED_PHOTOS = {
        brickworkExtension: 'https://buildaway.co.uk/img/home-extension.webp',
        firstFixElectrics: 'https://www.brightsparkelectrician.co.uk/uploads/1st%20%26%202nd%20Fix/At%20end%20of%202nd%20fix_Bright_Spark_Electricians.jpg',
        concreteFoundations: 'https://www.self-build.co.uk/wp-content/uploads/2013/07/foundations-property-self-build-project-2000x1333.jpg',
        timberTrusses: 'https://mbctimberframe.co.uk/wp-content/uploads/Truss-1-1900-w-7-5.jpg',
        biFoldExtension: 'https://img.expressbifolds.co.uk/spio/ret_img+q_cdnize+to_auto+s_webp:avif/www.expressbifolds.co.uk/wp-content/uploads/2018/09/img0004High_Res-1920x1128.jpg'
      };

      var BUILD_STAGES = [
        { num: 1, label: 'Groundworks & Foundations' },
        { num: 2, label: 'Brickwork & RSJ Steels' },
        { num: 3, label: 'Roof & Weatherproofing' },
        { num: 4, label: 'First Fix Electrics & Plumbing' },
        { num: 5, label: 'Plastering & Second Fix' },
        { num: 6, label: 'Snagging & Handover' }
      ];

      var PHOTO_PRESETS = [
        {
          label: 'RSJ Steel Beam',
          phase: 'Brickwork & Steels',
          caption: '203x203x46 UC RSJ structural steel beam installed on Class B engineering brick padstones and inspected by NNDC Building Control.',
          url: VERIFIED_PHOTOS.brickworkExtension
        },
        {
          label: 'First Fix Wiring',
          phase: 'First Fix',
          caption: 'First fix electrical circuits, consumer unit tails, and kitchen socket back-boxes chased and levelled at 1,150mm AFFL.',
          url: VERIFIED_PHOTOS.firstFixElectrics
        },
        {
          label: 'Roof Trusses',
          phase: 'Roofing',
          caption: 'Engineered C24 treated timber roof trusses craned into position, braced, and strapped ahead of breathable membrane.',
          url: VERIFIED_PHOTOS.timberTrusses
        },
        {
          label: 'Bi-Fold Glazing',
          phase: 'First Fix',
          caption: 'Thermally broken powder-coated aluminium bi-fold doors glazed with Part L solar-control units and flush weathered threshold.',
          url: VERIFIED_PHOTOS.biFoldExtension
        }
      ];

      var SITE_LEAD_AUTO_REPLIES = [
        'Thanks for the message! North Norfolk District Council Building Control are booked in for Thursday at 09:30—I will upload the sign-off certificate straight after.',
        'All noted on our site log. I have confirmed the measurements with our lead sparky and carpenter on site this morning.',
        'Cheers! I will snap a couple more progress photos before we lock up the site at 16:30 today.'
      ];
      var siteLeadReplyCursor = 0;

      function getDefaultProjects() {
        return {
          'proj-1': {
            id: 'proj-1',
            title: 'Rear Kitchen Extension & Structural Knock-Through',
            address: '14 Station Road, North Norfolk',
            postcode: 'NR27 9DS',
            ref: 'WHB-104-2026',
            clientName: 'David & Sarah Mitchell',
            baseContractNet: 45500,
            progress: 65,
            activeStage: 4,
            assignedBuilders: ['bld-2'],
            targetHandover: '12 Dec 2026',
            lastUpdated: '24 Nov 2026, 14:40',
            weather: '8°C • Crisp & Dry, Light SW Coastal Breeze',
            tradesOnSite: 'Sam Reed (SM), 2x NICEIC Electricians, 1x Heating Eng.',
            diaryNote: 'First fix electrics and plumbing completed across the new 300mm cavity wall and 203x203x46 UC RSJ steel opening. Wet underfloor heating loops pressure-tested at 4 bar over 100mm Celotex PIR insulation ahead of Friday morning liquid screed. North Norfolk District Council Building Control passed the pre-screed inspection.',
            photos: [
              {
                id: 'p-101',
                phase: 'First Fix',
                caption: 'First fix electrical circuits, consumer unit tails, and kitchen socket back-boxes installed in 300mm cavity wall ahead of plasterboarding.',
                date: '24 Nov 2026, 11:20',
                url: VERIFIED_PHOTOS.firstFixElectrics
              },
              {
                id: 'p-102',
                phase: 'Brickwork & Steels',
                caption: '300mm cavity brickwork raised to wall-plate height with 203x203x46 UC RSJ steel beam spanning the 4.5m rear kitchen knock-through.',
                date: '18 Nov 2026, 15:10',
                url: VERIFIED_PHOTOS.brickworkExtension
              },
              {
                id: 'p-103',
                phase: 'Roofing',
                caption: 'C24 timber roof structure cut, strapped, and felted with breathable membrane for full weatherproofing.',
                date: '12 Nov 2026, 13:45',
                url: VERIFIED_PHOTOS.timberTrusses
              },
              {
                id: 'p-104',
                phase: 'Groundworks',
                caption: '1,000mm deep trench foundations poured with C25 ready-mix concrete and signed off on site by NNDC Building Control.',
                date: '29 Oct 2026, 10:05',
                url: VERIFIED_PHOTOS.concreteFoundations
              }
            ],
            documents: [
              {
                id: 'd-101',
                title: 'JCT_Homeowner_Building_Contract_Signed.pdf',
                category: 'Contracts',
                date: '05 Oct 2026',
                size: '2.4 MB',
                status: 'JCT Signed',
                ref: 'JCT-HO/C-WHB-104',
                summary: 'Executed JCT Building Contract for a Homeowner/Occupier covering the single-storey rear kitchen extension and structural knock-through at 14 Station Road, NR27 9DS.',
                financials: 'Base Net Contract Sum: £45,500.00 • UK VAT @ 20%: £9,100.00 • Base Gross Sum: £54,600.00 inc. VAT'
              },
              {
                id: 'd-102',
                title: 'NNDC_Building_Control_Initial_Notice.pdf',
                category: 'Building Control',
                date: '08 Oct 2026',
                size: '1.1 MB',
                status: 'NNDC Approved',
                ref: 'NNDC-BC-2026/0841',
                summary: 'North Norfolk District Council Building Control statutory acceptance notice confirming inspection stages (Foundations, DPC, Oversite Insulation, RSJ Steel, Drainage, and Completion).',
                financials: 'Inspection Log: Foundations, RSJ Steel Beam & Pre-Screed Insulation Passed'
              },
              {
                id: 'd-103',
                title: 'Structural_Engineer_RSJ_Calculations.pdf',
                category: 'Structural',
                date: '11 Oct 2026',
                size: '4.8 MB',
                status: 'Stamped & Verified',
                ref: 'SE-CALCS-14SR-R2',
                summary: 'Chartered Structural Engineer calculation package specifying the 203x203x46 UC S275 steel beam, 440x215x140mm high-strength concrete padstones, and foundation load bearings.',
                financials: 'Compliance: Eurocode 3 & UK Building Regulations Approved Document A (Structure)'
              },
              {
                id: 'd-104',
                title: 'Stage_2_Valuation_Invoice_0042.pdf',
                category: 'Valuations & Invoices',
                date: '18 Nov 2026',
                size: '680 KB',
                status: 'Due Now',
                ref: 'INV-WHB-0042',
                summary: 'Stage 2 interim valuation covering completion of weather-tight roof structure, 203x203x46 UC RSJ steel installation, and first fix electrics & plumbing.',
                financials: 'Net Valuation: £13,650.00 • UK VAT @ 20%: £2,730.00 • Total Payable via BACS: £16,380.00 inc. VAT'
              },
              {
                id: 'd-105',
                title: 'NICEIC_Part_P_Electrical_Schedule.pdf',
                category: 'Certificates',
                date: '24 Nov 2026',
                size: '920 KB',
                status: 'First Fix Logged',
                ref: 'NICEIC-SCH-7671',
                summary: 'First fix circuit schedule and SPD/RCBO consumer unit upgrade specification prepared for Part P Building Regulations self-certification upon second fix testing.',
                financials: 'Standard: BS 7671:2018+A2:2022 (18th Edition IET Wiring Regulations)'
              }
            ],
            variations: [
              {
                id: 'var-101',
                code: 'VAR-01',
                title: 'Upgrade to Powder-Coated Aluminium Bi-Fold Doors (3.6m)',
                description: 'Upgrade from standard white uPVC patio sliders to thermally broken RAL 7016 anthracite powder-coated aluminium 3-pane bi-fold doors with flush weathered threshold and Part L solar-control glazing.',
                netAmount: 1850,
                vatAmount: 370,
                grossAmount: 2220,
                raisedDate: '23 Nov 2026',
                status: 'Pending Client Approval',
                signedBy: '',
                signedAt: ''
              },
              {
                id: 'var-102',
                code: 'VAR-02',
                title: 'Additional Underfloor Heating Zone in Utility',
                description: 'Extend wet underfloor heating manifold by 1 additional circuit into the adjoining utility room with dedicated programmable wall thermostat.',
                netAmount: 650,
                vatAmount: 130,
                grossAmount: 780,
                raisedDate: '16 Nov 2026',
                status: 'Approved',
                signedBy: 'David & Sarah Mitchell',
                signedAt: '17 Nov 2026, 18:15'
              }
            ],
            payments: [
              {
                id: 'pay-101',
                stage: 'Deposit (15%) — Contract Mobilisation & Materials',
                netAmount: 6825,
                grossAmount: 8190,
                dueDate: '05 Oct 2026',
                status: 'Paid'
              },
              {
                id: 'pay-102',
                stage: 'Stage 1 (30%) — Foundations, Brickwork & RSJ Steels',
                netAmount: 13650,
                grossAmount: 16380,
                dueDate: '04 Nov 2026',
                status: 'Paid'
              },
              {
                id: 'pay-103',
                stage: 'Stage 2 (30%) — Weathertight Roof & First Fix M&E',
                netAmount: 13650,
                grossAmount: 16380,
                dueDate: '25 Nov 2026',
                status: 'Due Now'
              },
              {
                id: 'pay-104',
                stage: 'Stage 3 (25%) — Plastering, Second Fix & Practical Completion',
                netAmount: 11375,
                grossAmount: 13650,
                dueDate: '12 Dec 2026',
                status: 'Upcoming'
              }
            ],
            messages: [
              {
                id: 'm-101',
                sender: 'builder',
                senderName: 'Sam Reed',
                text: 'Morning David & Sarah! Quick update from 14 Station Road: North Norfolk District Council Building Control passed our pre-screed insulation and first fix pipework inspection this morning.',
                time: '09:15'
              },
              {
                id: 'm-102',
                sender: 'client',
                senderName: 'David & Sarah Mitchell',
                text: 'Morning! Brilliant news on Building Control. Can we double-check the socket heights above the kitchen worktop?',
                time: '10:42'
              },
              {
                id: 'm-103',
                sender: 'builder',
                senderName: 'Sam Reed',
                text: 'All worktop socket back-boxes are set at 1,150mm AFFL as agreed on the kitchen plan. I have also uploaded VAR-01 for the anthracite aluminium bi-fold doors in your Variations tab.',
                time: '11:05'
              }
            ]
          },

          'proj-2': {
            id: 'proj-2',
            title: 'Loft Conversion & Dormer',
            address: '8 Coastguard Cottages, North Norfolk',
            postcode: 'NR27 9BU',
            ref: 'WHB-108-2026',
            clientName: 'Eleanor Hughes',
            baseContractNet: 32000,
            progress: 35,
            activeStage: 3,
            assignedBuilders: ['bld-2'],
            targetHandover: '22 Jan 2027',
            lastUpdated: '23 Nov 2026, 16:30',
            weather: '7°C • Moderate North Sea Breeze, Dry',
            tradesOnSite: 'Sam Reed (SM), 2x Carpenters, 1x Leadworker',
            diaryNote: 'Structural C24 timber dormer framing erected and wrapped in breathable roofing membrane with Code 5 milled lead flashings. 150mm Celotex PIR insulation fitted between rafters to achieve Part L thermal U-values. NNDC Building Control inspected the ridge steel beam and trimmer joists.',
            photos: [
              {
                id: 'p-201',
                phase: 'Roofing',
                caption: 'C24 graded structural timber dormer framing and roof trusses erected ahead of clay pantile re-tiling.',
                date: '23 Nov 2026, 15:45',
                url: VERIFIED_PHOTOS.timberTrusses
              },
              {
                id: 'p-202',
                phase: 'Brickwork & Steels',
                caption: 'Gable masonry rebuilt in NHL 3.5 hydraulic lime mortar with padstones bedded for new ridge steel beam.',
                date: '14 Nov 2026, 12:30',
                url: VERIFIED_PHOTOS.brickworkExtension
              }
            ],
            documents: [
              {
                id: 'd-201',
                title: 'JCT_Homeowner_Building_Contract_Signed.pdf',
                category: 'Contracts',
                date: '19 Oct 2026',
                size: '2.1 MB',
                status: 'JCT Signed',
                ref: 'JCT-HO/C-WHB-108',
                summary: 'Signed JCT Homeowner Building Contract covering loft conversion, rear dormer construction, and clay pantile re-tiling at 8 Coastguard Cottages, NR27 9BU.',
                financials: 'Base Net Contract Sum: £32,000.00 • UK VAT @ 20%: £6,400.00 • Base Gross Sum: £38,400.00 inc. VAT'
              },
              {
                id: 'd-202',
                title: 'NNDC_Building_Control_Initial_Notice.pdf',
                category: 'Building Control',
                date: '22 Oct 2026',
                size: '1.0 MB',
                status: 'NNDC Approved',
                ref: 'NNDC-BC-2026/0912',
                summary: 'North Norfolk District Council Building Control full plans approval covering dormer structural trimmer joists, Part L roof insulation, and fire-escape windows.',
                financials: 'Inspection Log: Ridge Steel Beam & Dormer Timber Framing Passed'
              },
              {
                id: 'd-203',
                title: 'Stage_1_Valuation_Invoice_0038.pdf',
                category: 'Valuations & Invoices',
                date: '26 Oct 2026',
                size: '610 KB',
                status: 'Due Now',
                ref: 'INV-WHB-0038',
                summary: 'Stage 1 interim valuation covering perimeter scaffolding, roof strip, and structural ridge steel installation at 8 Coastguard Cottages.',
                financials: 'Net Valuation: £9,600.00 • UK VAT @ 20%: £1,920.00 • Total Payable via BACS: £11,520.00 inc. VAT'
              }
            ],
            variations: [
              {
                id: 'var-201',
                code: 'VAR-01',
                title: 'Upgrade to Conservation Cast-Iron Style Roof Windows (x2)',
                description: 'Supply and install two conservation-grade centre-pivot roof windows with black external glazing bars to suit coastal cottage heritage aesthetics.',
                netAmount: 750,
                vatAmount: 150,
                grossAmount: 900,
                raisedDate: '22 Nov 2026',
                status: 'Pending Client Approval',
                signedBy: '',
                signedAt: ''
              }
            ],
            payments: [
              {
                id: 'pay-201',
                stage: 'Deposit (15%) — Scaffolding & Structural Steel Order',
                netAmount: 4800,
                grossAmount: 5760,
                dueDate: '19 Oct 2026',
                status: 'Paid'
              },
              {
                id: 'pay-202',
                stage: 'Stage 1 (30%) — Dormer Timber Framing & Leadwork',
                netAmount: 9600,
                grossAmount: 11520,
                dueDate: '26 Nov 2026',
                status: 'Due Now'
              },
              {
                id: 'pay-203',
                stage: 'Stage 2 (30%) — First Fix Electrics, Plumbing & Insulation',
                netAmount: 9600,
                grossAmount: 11520,
                dueDate: '18 Dec 2026',
                status: 'Upcoming'
              },
              {
                id: 'pay-204',
                stage: 'Stage 3 (25%) — Plastering, Second Fix & Handover',
                netAmount: 8000,
                grossAmount: 9600,
                dueDate: '22 Jan 2027',
                status: 'Upcoming'
              }
            ],
            messages: [
              {
                id: 'm-201',
                sender: 'builder',
                senderName: 'Sam Reed',
                text: 'Afternoon Eleanor, the C24 dormer timber framing and breathable membrane went on smoothly today—just uploaded a fresh photo to your gallery.',
                time: '16:35'
              }
            ]
          }
        };
      }

      var projects = getDefaultProjects();

      var DEMO_SESSION_KEY = 'oti_demo_session_v1';

      var appState = {
        role: 'client',
        projectId: 'proj-1',
        activeTab: 'photos',
        photoFilter: 'All',
        docFilter: 'All',
        lightboxIndex: 0,
        stagedPhotoUrl: null,
        signingVariationId: null,
        ownerUnlocked: false,
        demoRole: null,
        demoUserEmail: ''
      };

      (function restoreDemoSession() {
        try {
          var rawSession = window.sessionStorage.getItem(DEMO_SESSION_KEY);
          if (rawSession) {
            var parsedSession = JSON.parse(rawSession);
            if (parsedSession && parsedSession.role) {
              appState.demoRole = parsedSession.role;
              appState.demoUserEmail = parsedSession.email || '';
              appState.ownerUnlocked = parsedSession.role === 'owner';
            }
          }
        } catch (err) {}
      })();

      function setDemoSession(role, email) {
        appState.demoRole = role;
        appState.demoUserEmail = email || '';
        appState.ownerUnlocked = role === 'owner';
        try {
          window.sessionStorage.setItem(DEMO_SESSION_KEY, JSON.stringify({
            role: appState.demoRole,
            email: appState.demoUserEmail
          }));
        } catch (err) {}
      }

      function clearDemoSession() {
        appState.demoRole = null;
        appState.demoUserEmail = '';
        appState.ownerUnlocked = false;
        try {
          window.sessionStorage.removeItem(DEMO_SESSION_KEY);
        } catch (err) {}
      }

      function loadPersistedState() {
        try {
          var raw = window.localStorage.getItem(STORAGE_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && parsed['proj-1'] && parsed['proj-2']) {
              projects = parsed;
            }
          }
        } catch (err) {
          projects = getDefaultProjects();
        }
        loadPersistedProfiles();
      }

      function loadPersistedProfiles() {
        try {
          var raw = window.localStorage.getItem(PROFILES_STORAGE_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.builders) && Array.isArray(parsed.clients)) {
              profiles = parsed;
            }
          }
        } catch (err) {
          profiles = getDefaultProfiles();
        }
      }

      function savePersistedProfiles() {
        try {
          window.localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(profiles));
        } catch (err) {}

        if (firebaseState.db && firebaseState.configured) {
          firebaseState.db.collection('profiles').doc('directory').set(profiles, { merge: true }).catch(function (err) {
            console.warn('Firestore profiles write error:', err);
          });
        }
      }

      function savePersistedState(targetProjectId) {
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));
        } catch (err) {
          // Ignore storage quota errors if user uploads a large local image
        }

        if (firebaseState.db && firebaseState.configured) {
          var pid = targetProjectId || appState.projectId;
          var projData = projects[pid];
          if (projData) {
            firebaseState.db.collection('projects').doc(pid).set(projData, { merge: true }).catch(function (err) {
              console.warn('Firestore write error:', err);
              if (err && err.code === 'permission-denied') {
                showToast('Sign in required to save changes to Firestore', 'info');
              } else {
                showToast('Cloud sync failed: ' + (err && err.message ? err.message : 'Unknown error'), 'info');
              }
            });
          }
        }
      }

      // =====================================================================
      // FIREBASE & CLOUD FIRESTORE INTEGRATION
      // =====================================================================
      function isValidFirebaseConfig(cfg) {
        return !!(cfg && cfg.apiKey && cfg.projectId && cfg.apiKey !== 'YOUR_API_KEY' && cfg.projectId !== 'YOUR_PROJECT_ID');
      }

      function getActiveFirebaseConfig() {
        try {
          var raw = window.localStorage.getItem(FIREBASE_CONFIG_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (isValidFirebaseConfig(parsed)) return parsed;
          }
        } catch (err) {}
        return isValidFirebaseConfig(DEFAULT_FIREBASE_CONFIG) ? DEFAULT_FIREBASE_CONFIG : null;
      }

      function parseFirebaseConfigInput(rawText) {
        var text = String(rawText || '').trim();
        if (!text) return null;
        try {
          return JSON.parse(text);
        } catch (e) {
          // Support pasting JS snippet like: const firebaseConfig = { apiKey: "...", ... };
          var startIdx = text.indexOf('{');
          var endIdx = text.lastIndexOf('}');
          if (startIdx === -1 || endIdx === -1) return null;
          var objBody = text.slice(startIdx, endIdx + 1);
          var extracted = {};
          var keys = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId', 'databaseURL'];
          keys.forEach(function (k) {
            var re = new RegExp('["\']?' + k + '["\']?\\s*:\\s*["\']([^"\']+)["\']');
            var m = objBody.match(re);
            if (m && m[1]) extracted[k] = m[1].trim();
          });
          return isValidFirebaseConfig(extracted) ? extracted : null;
        }
      }

      function updateDbStatusUI(status, label) {
        var pill = document.getElementById('db-status-pill');
        var dot = document.getElementById('db-status-dot');
        var text = document.getElementById('db-status-text');
        var banner = document.getElementById('firebase-modal-status-banner');
        if (!pill || !dot || !text) return;

        if (status === 'live') {
          pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 hover:bg-emerald-500/30 tracking-wider uppercase transition-colors cursor-pointer';
          dot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse';
          text.textContent = label || 'Firestore Live';
          if (banner) {
            banner.className = 'rounded-xl p-3.5 border text-xs font-medium bg-emerald-50 border-emerald-200 text-emerald-900';
            var activeCfg = getActiveFirebaseConfig();
            banner.innerHTML = 'Connected to Cloud Firestore project <strong>' + escapeHtml(activeCfg ? activeCfg.projectId : '') + '</strong>. Real-time sync is active.';
          }
        } else if (status === 'auth-required') {
          pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-sky-500/20 text-sky-400 border border-sky-500/30 hover:bg-sky-500/30 tracking-wider uppercase transition-colors cursor-pointer';
          dot.className = 'w-2 h-2 rounded-full bg-sky-400';
          text.textContent = label || 'Sign In to Sync';
          if (banner) {
            banner.className = 'rounded-xl p-3.5 border text-xs font-medium bg-sky-50 border-sky-200 text-sky-900';
            banner.innerHTML = 'Firebase is configured. <strong>Sign In</strong> to sync live project updates with Cloud Firestore.';
          }
        } else {
          pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-400 border border-amber-500/30 hover:bg-amber-500/30 tracking-wider uppercase transition-colors cursor-pointer';
          dot.className = 'w-2 h-2 rounded-full bg-amber-400 animate-pulse';
          text.textContent = label || 'Local Demo';
          if (banner) {
            banner.className = 'rounded-xl p-3.5 border text-xs font-medium bg-amber-50 border-amber-200 text-amber-900';
            banner.innerHTML = 'Currently running in <strong>Local Demo Mode</strong> (browser localStorage). Paste your Firebase web app config below to enable live Cloud Firestore sync &amp; Authentication.';
          }
        }
      }

      function updateAuthUI() {
        var area = document.getElementById('auth-user-area');
        if (!area) return;
        if (firebaseState.user) {
          var displayLabel = firebaseState.user.displayName || firebaseState.user.email || 'Signed In';
          var roleBadge = firebaseState.userRole === 'owner'
            ? 'Owner'
            : (firebaseState.userRole === 'builder' ? 'Builder' : 'Client');
          var roleColor = firebaseState.userRole === 'owner'
            ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
            : (firebaseState.userRole === 'builder'
              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
              : 'bg-sky-500/20 text-sky-300 border-sky-500/30');
          area.innerHTML =
            '<span class="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-slate-900 border border-slate-700 text-slate-200">' +
              '<span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase border ' + roleColor + '">' + roleBadge + '</span>' +
              '<span class="max-w-[130px] truncate">' + escapeHtml(displayLabel) + '</span>' +
            '</span>' +
            '<button type="button" data-action="sign-out" class="px-3 py-2 rounded-xl text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700 transition-colors shrink-0">Sign Out</button>';
        } else if (appState.demoRole) {
          var demoBadge = appState.demoRole === 'owner' ? 'Owner' : (appState.demoRole === 'builder' ? 'Builder' : 'Client');
          var demoLabel = appState.demoUserEmail || (demoBadge + ' Demo');
          area.innerHTML =
            '<span class="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-slate-900 border border-slate-700 text-slate-200">' +
              '<span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase border bg-amber-500/20 text-amber-300 border-amber-500/40">' + demoBadge + '</span>' +
              '<span class="max-w-[130px] truncate">' + escapeHtml(demoLabel) + '</span>' +
            '</span>' +
            '<button type="button" data-action="sign-out" class="px-3 py-1.5 lg:py-2 rounded-xl text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700 transition-colors shrink-0 whitespace-nowrap">Sign Out</button>';
        } else {
          area.innerHTML =
            '<button id="btn-auth-open" type="button" data-action="open-auth-modal" class="px-3 py-1.5 lg:py-2 rounded-xl text-xs font-semibold bg-amber-700 hover:bg-amber-800 text-white transition-colors shrink-0 whitespace-nowrap">Sign In</button>';
        }

        var navBuilder = document.getElementById('nav-link-builder');
        var navOwner = document.getElementById('nav-link-owner');
        var resetBtn = document.getElementById('btn-reset-demo');
        var isClientOnly = !!((firebaseState.user && firebaseState.userRole === 'client') || (!firebaseState.user && appState.demoRole === 'client'));
        var isBuilderOnly = !!((firebaseState.user && firebaseState.userRole === 'builder') || (!firebaseState.user && appState.demoRole === 'builder'));
        if (navBuilder) navBuilder.classList.toggle('hidden', isClientOnly);
        if (navOwner) navOwner.classList.toggle('hidden', isClientOnly || isBuilderOnly);
        if (resetBtn) resetBtn.classList.toggle('hidden', isClientOnly);
      }

      function refreshProjectSelector() {
        var select = document.getElementById('project-selector');
        if (!select) return;
        var currentVal = appState.projectId;
        var keys = Object.keys(projects);
        if (!keys.length) return;
        select.innerHTML = keys.map(function (k) {
          var p = projects[k];
          return '<option value="' + escapeHtml(k) + '">' + escapeHtml(p.address + ', ' + p.postcode + ' — ' + p.title) + '</option>';
        }).join('');
        if (projects[currentVal]) {
          select.value = currentVal;
        } else {
          appState.projectId = keys[0];
          select.value = keys[0];
        }
      }

      function seedProjectsToFirestore(forceOverwrite) {
        if (!firebaseState.db) {
          showToast('Connect Firebase first before seeding Firestore', 'info');
          return Promise.resolve(false);
        }
        var defaults = getDefaultProjects();
        var batch = firebaseState.db.batch();
        Object.keys(defaults).forEach(function (pid) {
          var ref = firebaseState.db.collection('projects').doc(pid);
          batch.set(ref, defaults[pid], { merge: !forceOverwrite });
        });
        return batch.commit().then(function () {
          showToast('Seeded default projects to Cloud Firestore', 'success');
          return true;
        }).catch(function (err) {
          console.warn('Firestore seed error:', err);
          showToast('Could not seed Firestore: ' + (err && err.message ? err.message : 'Check security rules / sign in'), 'info');
          return false;
        });
      }

      function provisionFirebaseAuthUser(email, password, displayName, role, profileId, projectId) {
        var cfg = getActiveFirebaseConfig();
        if (!cfg || !firebaseState.configured || typeof window.firebase === 'undefined') {
          return Promise.resolve({ created: false, reason: 'not-configured' });
        }
        if (!password || password.length < 6) {
          return Promise.resolve({ created: false, reason: 'no-password' });
        }

        var secondaryApp = null;
        try {
          var existing = window.firebase.apps.find(function (a) { return a.name === 'secondaryAdminApp'; });
          secondaryApp = existing || window.firebase.initializeApp(cfg, 'secondaryAdminApp');
        } catch (err) {
          return Promise.resolve({ created: false, reason: err.message });
        }

        return secondaryApp.auth().createUserWithEmailAndPassword(email, password).then(function (cred) {
          var newUid = cred.user.uid;
          return cred.user.updateProfile({ displayName: displayName }).catch(function () {}).then(function () {
            return firebaseState.db.collection('users').doc(newUid).set({
              email: email,
              displayName: displayName,
              role: role,
              profileId: profileId || '',
              projectId: projectId || '',
              createdByOwner: true,
              createdAt: new Date().toISOString()
            }, { merge: true });
          }).then(function () {
            return secondaryApp.auth().signOut().catch(function () {});
          }).then(function () {
            return { created: true, uid: newUid };
          });
        }).catch(function (err) {
          return secondaryApp.auth().signOut().catch(function () {}).then(function () {
            return { created: false, reason: err && err.message ? err.message : 'Auth creation failed' };
          });
        });
      }

      function subscribeToProjects() {
        if (!firebaseState.db) return;
        if (firebaseState.unsubscribeProjects) {
          firebaseState.unsubscribeProjects();
          firebaseState.unsubscribeProjects = null;
        }

        firebaseState.unsubscribeProjects = firebaseState.db.collection('projects').onSnapshot(function (snapshot) {
          if (snapshot.empty) {
            // Seed default projects if Firestore collection is brand new
            seedProjectsToFirestore(false);
            return;
          }
          var updated = {};
          snapshot.forEach(function (doc) {
            updated[doc.id] = doc.data();
          });
          projects = updated;
          firebaseState.connected = true;
          updateDbStatusUI('live', 'Firestore Live');
          refreshProjectSelector();
          renderAll();
        }, function (err) {
          console.warn('Firestore listener error:', err);
          firebaseState.connected = false;
          if (err && err.code === 'permission-denied') {
            updateDbStatusUI('auth-required', 'Sign In to Sync');
          } else {
            updateDbStatusUI('local', 'Local Demo');
          }
        });
      }

      function subscribeToProfiles() {
        if (!firebaseState.db) return;
        if (firebaseState.unsubscribeProfiles) {
          firebaseState.unsubscribeProfiles();
          firebaseState.unsubscribeProfiles = null;
        }
        firebaseState.unsubscribeProfiles = firebaseState.db.collection('profiles').doc('directory').onSnapshot(function (doc) {
          if (doc.exists) {
            var data = doc.data();
            if (data && Array.isArray(data.builders) && Array.isArray(data.clients)) {
              profiles = data;
              renderOwnerConsole();
            }
          } else {
            firebaseState.db.collection('profiles').doc('directory').set(profiles, { merge: true }).catch(function () {});
          }
        }, function () {});
      }

      function loadUserRole(user) {
        if (!firebaseState.db || !user) return Promise.resolve('client');
        var emailLower = (user.email || '').toLowerCase();
        var isDesignatedOwner = OWNER_EMAILS.some(function (e) { return e.toLowerCase() === emailLower; });
        var userRef = firebaseState.db.collection('users').doc(user.uid);
        return userRef.get().then(function (doc) {
          if (doc.exists && doc.data().role) {
            if (isDesignatedOwner && doc.data().role !== 'owner') {
              return userRef.set({ role: 'owner' }, { merge: true }).then(function () { return 'owner'; });
            }
            return doc.data().role;
          }
          var defaultRole = isDesignatedOwner ? 'owner' : 'client';
          return userRef.set({
            email: user.email || '',
            displayName: user.displayName || '',
            role: defaultRole,
            createdAt: new Date().toISOString()
          }, { merge: true }).then(function () {
            return defaultRole;
          });
        }).catch(function () {
          return isDesignatedOwner ? 'owner' : 'client';
        });
      }

      function initFirebaseIfConfigured() {
        var cfg = getActiveFirebaseConfig();
        if (!cfg || typeof window.firebase === 'undefined') {
          firebaseState.configured = false;
          firebaseState.connected = false;
          updateDbStatusUI('local', 'Local Demo');
          updateAuthUI();
          return;
        }

        try {
          if (!window.firebase.apps.length) {
            window.firebase.initializeApp(cfg);
          }
          firebaseState.auth = window.firebase.auth();
          firebaseState.db = window.firebase.firestore();
          firebaseState.configured = true;

          firebaseState.auth.onAuthStateChanged(function (user) {
            firebaseState.user = user;
            if (user) {
              loadUserRole(user).then(function (role) {
                firebaseState.userRole = role;
                updateAuthUI();
                if (role === 'client' && (appState.role === 'builder' || appState.role === 'owner')) {
                  switchRole('client');
                }
                if (role === 'builder' && appState.role === 'owner') {
                  switchRole('builder');
                }
                if (typeof global.onOtiRoleGuard === 'function') {
                  global.onOtiRoleGuard(role);
                }
                subscribeToProjects();
                subscribeToProfiles();
                subscribeToNotifications();
                if (firebaseState.fcmToken) {
                  saveFcmTokenToFirestore(firebaseState.fcmToken);
                }
              });
            } else {
              firebaseState.userRole = null;
              updateAuthUI();
              if (typeof global.onOtiRoleGuard === 'function') {
                global.onOtiRoleGuard(null);
              }
              subscribeToProjects();
              subscribeToNotifications();
            }
          });

          registerServiceWorkerAndFcm(cfg);
        } catch (err) {
          console.error('Firebase init error:', err);
          firebaseState.configured = false;
          firebaseState.connected = false;
          updateDbStatusUI('local', 'Local Demo');
          showToast('Firebase config error: ' + err.message, 'info');
        }
      }

      // =====================================================================
      // PWA & MOBILE PUSH NOTIFICATIONS (FCM + WEB NOTIFICATIONS)
      // =====================================================================
      function getActiveVapidKey() {
        try {
          var stored = window.localStorage.getItem(FIREBASE_VAPID_KEY_STORAGE);
          if (stored && stored.trim()) return stored.trim();
        } catch (err) {}
        return DEFAULT_VAPID_KEY || '';
      }

      function updateNotificationBtnUI() {
        var btn = document.getElementById('btn-enable-notifications');
        var label = document.getElementById('notif-btn-label');
        if (!btn || !label) return;
        var granted = typeof Notification !== 'undefined' && Notification.permission === 'granted';
        if (granted && (firebaseState.fcmToken || firebaseState.connected)) {
          btn.className = 'hidden lg:inline-flex px-3 py-2 rounded-xl text-xs font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 transition-colors shrink-0 items-center gap-1.5 whitespace-nowrap';
          label.textContent = 'Alerts On';
        } else if (granted) {
          btn.className = 'hidden lg:inline-flex px-3 py-2 rounded-xl text-xs font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40 transition-colors shrink-0 items-center gap-1.5 whitespace-nowrap';
          label.textContent = 'Alerts On';
        } else {
          btn.className = 'hidden lg:inline-flex px-3 py-2 rounded-xl text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-amber-400 border border-slate-700 transition-colors shrink-0 items-center gap-1.5 whitespace-nowrap';
          label.textContent = 'Alerts';
        }
      }

      function registerServiceWorkerAndFcm(cfg) {
        if (!('serviceWorker' in navigator)) return;
        navigator.serviceWorker.register('./firebase-messaging-sw.js').then(function (reg) {
          firebaseState.swRegistration = reg;
          var sw = reg.active || reg.waiting || reg.installing;
          if (sw && cfg) {
            sw.postMessage({ type: 'INIT_FIREBASE_CONFIG', config: cfg });
          }
          if (typeof window.firebase !== 'undefined' && window.firebase.messaging && window.firebase.messaging.isSupported && window.firebase.messaging.isSupported()) {
            try {
              firebaseState.messaging = window.firebase.messaging();
              firebaseState.messaging.onMessage(function (payload) {
                var notif = payload.notification || {};
                var title = notif.title || 'Olive Tree Interiors Update';
                var body = notif.body || 'New update in your build portal.';
                showToast(title + ': ' + body, 'info');
                showLocalDeviceNotification(title, body);
              });
              if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                fetchAndSaveFcmToken();
              }
            } catch (err) {
              console.warn('FCM init warning:', err);
            }
          }
        }).catch(function (err) {
          console.warn('Service worker registration skipped:', err);
        });
      }

      function saveFcmTokenToFirestore(token) {
        if (!firebaseState.db || !firebaseState.user || !token) return;
        var tokenDocId = token.slice(-24);
        firebaseState.db.collection('users').doc(firebaseState.user.uid)
          .collection('fcmTokens').doc(tokenDocId).set({
            token: token,
            role: firebaseState.userRole || appState.role || 'client',
            platform: navigator.userAgent.slice(0, 120),
            updatedAt: new Date().toISOString()
          }, { merge: true }).catch(function (err) {
            console.warn('Failed to store FCM token:', err);
          });
      }

      function fetchAndSaveFcmToken() {
        if (!firebaseState.messaging || !firebaseState.swRegistration) return Promise.resolve(null);
        var vapidKey = getActiveVapidKey();
        if (!vapidKey) return Promise.resolve(null);
        return firebaseState.messaging.getToken({
          vapidKey: vapidKey,
          serviceWorkerRegistration: firebaseState.swRegistration
        }).then(function (token) {
          if (token) {
            firebaseState.fcmToken = token;
            saveFcmTokenToFirestore(token);
            updateNotificationBtnUI();
          }
          return token;
        }).catch(function (err) {
          console.warn('FCM getToken error:', err);
          return null;
        });
      }

      function showLocalDeviceNotification(title, body) {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        try {
          if (firebaseState.swRegistration && firebaseState.swRegistration.showNotification) {
            firebaseState.swRegistration.showNotification(title, {
              body: body,
              icon: './icon-192.png',
              badge: './icon-192.png',
              tag: 'whb-portal-alert',
              renotify: true
            });
          } else {
            new Notification(title, { body: body, icon: './icon-192.png' });
          }
        } catch (err) {}
      }

      function enablePhoneNotifications() {
        var isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
        var isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
        if (isIos && !isStandalone) {
          showToast('On iPhone: tap Share → "Add to Home Screen" first, then open the app to enable phone alerts.', 'info');
          return;
        }
        if (typeof Notification === 'undefined') {
          showToast('This browser does not support push notifications.', 'info');
          return;
        }
        Notification.requestPermission().then(function (permission) {
          updateNotificationBtnUI();
          if (permission !== 'granted') {
            showToast('Notifications were blocked. Enable them in browser/phone settings.', 'info');
            return;
          }
          if (firebaseState.configured && getActiveVapidKey()) {
            fetchAndSaveFcmToken().then(function (token) {
              if (token) {
                showToast('Phone push notifications enabled & linked to your account!', 'success');
              } else {
                showToast('Browser alerts enabled! Add your VAPID key in Firebase Setup for background phone push.', 'success');
              }
            });
          } else {
            showToast('Alerts enabled! Connect Firebase + VAPID key for background phone push.', 'success');
          }
          showLocalDeviceNotification('Olive Tree Interiors Portal', 'Notifications are now active on this device.');
        });
      }

      function queueNotification(type, targetRole, title, body) {
        if (!firebaseState.db || !firebaseState.configured) return;
        var proj = getCurrentProject();
        firebaseState.db.collection('notifications').add({
          projectId: proj.id,
          projectName: proj.address + ', ' + proj.postcode,
          type: type,
          targetRole: targetRole,
          title: title,
          body: body,
          createdAtMs: Date.now(),
          createdByUid: firebaseState.user ? firebaseState.user.uid : 'anonymous',
          sent: false
        }).catch(function (err) {
          console.warn('Notification queue error:', err);
        });
      }

      function subscribeToNotifications() {
        if (!firebaseState.db) return;
        if (firebaseState.unsubscribeNotifications) {
          firebaseState.unsubscribeNotifications();
          firebaseState.unsubscribeNotifications = null;
        }
        firebaseState.unsubscribeNotifications = firebaseState.db.collection('notifications')
          .where('createdAtMs', '>', firebaseState.sessionStartedAt)
          .onSnapshot(function (snapshot) {
            snapshot.docChanges().forEach(function (change) {
              if (change.type !== 'added') return;
              var n = change.doc.data();
              if (!n) return;
              // Don't notify the same user/tab that triggered the event
              if (firebaseState.user && n.createdByUid === firebaseState.user.uid) return;
              var currentRole = firebaseState.userRole || appState.role;
              if (n.targetRole && n.targetRole !== currentRole) return;
              showToast(n.title + ': ' + n.body, 'info');
              showLocalDeviceNotification(n.title, n.body);
            });
          }, function () {});
      }

      function compressImageFile(file, maxWidth, quality, callback) {
        var reader = new FileReader();
        reader.onload = function (ev) {
          var img = new Image();
          img.onload = function () {
            var scale = img.width > maxWidth ? (maxWidth / img.width) : 1;
            var w = Math.round(img.width * scale);
            var h = Math.round(img.height * scale);
            var canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            var ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, w, h);
            try {
              callback(canvas.toDataURL('image/jpeg', quality));
            } catch (err) {
              callback(ev.target.result);
            }
          };
          img.onerror = function () {
            callback(ev.target.result);
          };
          img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
      }

      function getCurrentProject() {
        return projects[appState.projectId] || projects['proj-1'];
      }

      function getSiteLead(proj) {
        var p = proj || getCurrentProject();
        var leadName = (p && p.siteLeadName) ? String(p.siteLeadName).trim() : '';
        var matchedBuilder = null;

        if (leadName) {
          matchedBuilder = profiles.builders.find(function (b) {
            return b.name && b.name.toLowerCase() === leadName.toLowerCase();
          });
        } else if (p && Array.isArray(p.assignedBuilders) && p.assignedBuilders.length) {
          matchedBuilder = profiles.builders.find(function (b) {
            return b.id === p.assignedBuilders[0];
          }) || null;
          if (matchedBuilder) leadName = matchedBuilder.name;
        }

        if (!leadName) leadName = 'On-Site Lead';
        var title = (matchedBuilder && matchedBuilder.title) ? matchedBuilder.title : 'On-Site Lead';
        var parts = leadName.replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
        var initials = parts.length >= 2
          ? (parts[0][0] + parts[1][0]).toUpperCase()
          : (leadName.slice(0, 2) || 'SL').toUpperCase();

        return {
          name: leadName,
          title: title,
          initials: initials
        };
      }

      function formatGBP(amount) {
        return '£' + Math.round(Number(amount || 0)).toLocaleString('en-GB');
      }

      function getContractTotals(proj) {
        var approvedVarsNet = proj.variations
          .filter(function (v) { return v.status === 'Approved'; })
          .reduce(function (sum, v) { return sum + Number(v.netAmount || 0); }, 0);
        var totalNet = Number(proj.baseContractNet || 0) + approvedVarsNet;
        var totalGross = Math.round(totalNet * 1.2);
        return {
          approvedVarsNet: approvedVarsNet,
          totalNet: totalNet,
          totalGross: totalGross
        };
      }

      function getNowTime24() {
        var now = new Date();
        var hh = String(now.getHours()).padStart(2, '0');
        var mm = String(now.getMinutes()).padStart(2, '0');
        return hh + ':' + mm;
      }

      function escapeHtml(value) {
        if (value === null || value === undefined) return '';
        return String(value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function showToast(message, variant) {
        var container = document.getElementById('toast-container');
        if (!container) return;
        var toast = document.createElement('div');
        var borderClass = variant === 'success' ? 'border-emerald-500/60' : 'border-amber-500/60';
        var dotClass = variant === 'success' ? 'bg-emerald-400' : 'bg-amber-400';
        toast.className = 'pointer-events-auto bg-slate-900 text-white border ' + borderClass + ' px-4 py-3 rounded-xl shadow-lg text-xs sm:text-sm font-medium flex items-center gap-2.5 transition-opacity duration-200';
        toast.innerHTML = '<span class="w-2 h-2 rounded-full ' + dotClass + ' shrink-0"></span><span>' + escapeHtml(message) + '</span>';
        container.appendChild(toast);
        setTimeout(function () {
          toast.style.opacity = '0';
          setTimeout(function () {
            if (toast.parentNode) toast.parentNode.removeChild(toast);
          }, 220);
        }, 3000);
      }
  function renderSharedHeader() {
    var proj = getCurrentProject();
    var siteLead = getSiteLead(proj);
    var page = global.OTI_PAGE || 'client';

    var headerContext = document.getElementById('header-context-label');
    if (headerContext) {
      if (page === 'client') {
        headerContext.textContent = 'Client Portal • ' + proj.clientName + ' (' + proj.postcode + ')';
      } else if (page === 'builder') {
        headerContext.textContent = 'Site Admin Console • ' + proj.address + ', ' + proj.postcode;
      } else {
        headerContext.textContent = 'Owner Console (Chris) • Olive Tree Interiors';
      }
    }

    var headerSiteLead = document.getElementById('header-site-lead');
    if (headerSiteLead) {
      headerSiteLead.innerHTML = 'On Site Today: <strong class="text-slate-700">' + escapeHtml(siteLead.name) + '</strong> (' + escapeHtml(siteLead.title) + ')';
    }
    var headerInitials = document.getElementById('header-site-lead-initials');
    if (headerInitials) headerInitials.textContent = siteLead.initials;
  }

  function renderAll() {
    renderSharedHeader();
    if (typeof global.onOtiRender === 'function') {
      global.onOtiRender();
    }
  }

  function renderOwnerConsole() {
    if (typeof global.onOtiOwnerRender === 'function') {
      global.onOtiOwnerRender();
    }
  }

  function switchRole(newRole) {
    if (typeof global.onOtiRoleGuard === 'function') {
      global.onOtiRoleGuard(newRole);
    }
  }

  function updateThemeUI() {
    var isDark = document.documentElement.classList.contains('dark');
    var iconEls = document.querySelectorAll('.theme-icon-label');
    for (var i = 0; i < iconEls.length; i++) {
      iconEls[i].textContent = isDark ? '☀️' : '🌙';
    }
    var txtEl = document.getElementById('theme-btn-text');
    if (txtEl) txtEl.textContent = isDark ? 'Light' : 'Dark';
  }

  var deferredInstallPrompt = null;
  function initMobileInstallPrompt() {
    var isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    var isMobileViewport = window.innerWidth < 1024 || /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
    if (isStandalone || !isMobileViewport) return;

    var banner = document.getElementById('pwa-install-prompt');
    var iosHint = document.getElementById('pwa-ios-hint');
    var actionBtn = document.getElementById('btn-pwa-install-action');
    if (!banner) return;

    var isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (isIos && iosHint) {
      iosHint.classList.remove('hidden');
      if (actionBtn) actionBtn.textContent = 'Got It';
    }
    banner.classList.remove('hidden');
  }

  function initSharedUI() {
    loadPersistedState();
    refreshProjectSelector();

    var projSel = document.getElementById('project-selector');
    if (projSel) {
      projSel.addEventListener('change', function (e) {
        appState.projectId = e.target.value;
        appState.photoFilter = 'All';
        appState.docFilter = 'All';
        renderAll();
        showToast('Loaded project: ' + getCurrentProject().address, 'info');
      });
    }

    var fbForm = document.getElementById('firebase-config-form');
    if (fbForm) {
      fbForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var rawInput = document.getElementById('firebase-config-input').value;
        var vapidInput = document.getElementById('firebase-vapid-input').value.trim();
        var parsed = parseFirebaseConfigInput(rawInput);
        if (!parsed) {
          showToast('Invalid Firebase config. Please paste valid JSON or JS firebaseConfig.', 'info');
          return;
        }
        try {
          window.localStorage.setItem(FIREBASE_CONFIG_KEY, JSON.stringify(parsed));
          if (vapidInput) {
            window.localStorage.setItem(FIREBASE_VAPID_KEY_STORAGE, vapidInput);
          } else {
            window.localStorage.removeItem(FIREBASE_VAPID_KEY_STORAGE);
          }
        } catch (err) {}
        document.getElementById('firebase-modal').classList.add('hidden');
        initFirebaseIfConfigured();
        showToast('Firebase config saved! Connecting to ' + parsed.projectId + '...', 'success');
      });
    }

    var authForm = document.getElementById('auth-email-form');
    if (authForm) {
      authForm.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!firebaseState.auth) return;
        var email = document.getElementById('auth-email-input').value.trim();
        var password = document.getElementById('auth-password-input').value;
        var errBox = document.getElementById('auth-error-msg');
        errBox.classList.add('hidden');

        if (firebaseState.authMode === 'signup') {
          var selectedRole = document.getElementById('auth-role-select').value || 'client';
          firebaseState.auth.createUserWithEmailAndPassword(email, password).then(function (cred) {
            return firebaseState.db.collection('users').doc(cred.user.uid).set({
              email: email,
              displayName: email.split('@')[0],
              role: selectedRole,
              createdAt: new Date().toISOString()
            }, { merge: true }).then(function () {
              firebaseState.userRole = selectedRole;
              document.getElementById('auth-modal').classList.add('hidden');
              showToast('Account created as ' + (selectedRole === 'builder' ? 'Builder' : 'Client'), 'success');
            });
          }).catch(function (err) {
            errBox.textContent = err.message || 'Sign up failed';
            errBox.classList.remove('hidden');
          });
        } else {
          firebaseState.auth.signInWithEmailAndPassword(email, password).then(function () {
            document.getElementById('auth-modal').classList.add('hidden');
            showToast('Signed in successfully', 'success');
          }).catch(function (err) {
            errBox.textContent = err.message || 'Sign in failed';
            errBox.classList.remove('hidden');
          });
        }
      });
    }

    document.addEventListener('click', function (e) {
      var trigger = e.target.closest('[data-action]');
      if (!trigger) {
        if (e.target.id === 'firebase-modal') document.getElementById('firebase-modal').classList.add('hidden');
        if (e.target.id === 'auth-modal') document.getElementById('auth-modal').classList.add('hidden');
        return;
      }
      var action = trigger.dataset.action;

      if (action === 'toggle-mobile-controls') {
        var drawer = document.getElementById('top-controls-drawer');
        if (drawer) {
          var isHidden = drawer.classList.contains('hidden');
          drawer.classList.toggle('hidden', !isHidden);
          drawer.classList.toggle('flex', isHidden);
        }
      } else if (action === 'toggle-theme') {
        var isNowDark = !document.documentElement.classList.contains('dark');
        document.documentElement.classList.toggle('dark', isNowDark);
        try { window.localStorage.setItem('whb_theme_v1', isNowDark ? 'dark' : 'light'); } catch (err) {}
        updateThemeUI();
        showToast((isNowDark ? 'Dark' : 'Light') + ' mode enabled', 'info');
      } else if (action === 'enable-notifications') {
        enablePhoneNotifications();
      } else if (action === 'open-firebase-modal') {
        var activeCfg = getActiveFirebaseConfig();
        if (activeCfg) document.getElementById('firebase-config-input').value = JSON.stringify(activeCfg, null, 2);
        document.getElementById('firebase-vapid-input').value = getActiveVapidKey();
        document.getElementById('firebase-modal').classList.remove('hidden');
      } else if (action === 'close-firebase-modal') {
        document.getElementById('firebase-modal').classList.add('hidden');
      } else if (action === 'seed-firestore') {
        seedProjectsToFirestore(true);
      } else if (action === 'clear-firebase-config') {
        try { window.localStorage.removeItem(FIREBASE_CONFIG_KEY); } catch (err) {}
        if (firebaseState.unsubscribeProjects) { firebaseState.unsubscribeProjects(); firebaseState.unsubscribeProjects = null; }
        firebaseState.configured = false;
        firebaseState.connected = false;
        firebaseState.user = null;
        firebaseState.userRole = null;
        updateDbStatusUI('local', 'Local Demo');
        updateAuthUI();
        document.getElementById('firebase-config-input').value = '';
        document.getElementById('firebase-modal').classList.add('hidden');
        showToast('Disconnected from Firebase — using Local Demo Mode', 'info');
      } else if (action === 'open-auth-modal') {
        var notCfg = document.getElementById('auth-not-configured-notice');
        var formBox = document.getElementById('auth-form-container');
        if (firebaseState.configured) { notCfg.classList.add('hidden'); formBox.classList.remove('hidden'); }
        else { notCfg.classList.remove('hidden'); formBox.classList.add('hidden'); }
        document.getElementById('auth-error-msg').classList.add('hidden');
        document.getElementById('auth-modal').classList.remove('hidden');
      } else if (action === 'close-auth-modal') {
        document.getElementById('auth-modal').classList.add('hidden');
      } else if (action === 'open-firebase-from-auth') {
        document.getElementById('auth-modal').classList.add('hidden');
        document.getElementById('firebase-modal').classList.remove('hidden');
      } else if (action === 'switch-auth-mode') {
        firebaseState.authMode = trigger.dataset.mode === 'signup' ? 'signup' : 'signin';
        var isSignup = firebaseState.authMode === 'signup';
        document.getElementById('auth-tab-signin').className = isSignup ? 'py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900' : 'py-1.5 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-xs';
        document.getElementById('auth-tab-signup').className = isSignup ? 'py-1.5 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-xs' : 'py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900';
        document.getElementById('auth-role-wrapper').classList.toggle('hidden', !isSignup);
        document.getElementById('auth-submit-btn').textContent = isSignup ? 'Create Account' : 'Sign In with Email';
        document.getElementById('auth-error-msg').classList.add('hidden');
      } else if (action === 'google-signin') {
        if (!firebaseState.auth) return;
        var provider = new window.firebase.auth.GoogleAuthProvider();
        firebaseState.auth.signInWithPopup(provider).then(function () {
          document.getElementById('auth-modal').classList.add('hidden');
          showToast('Signed in with Google', 'success');
        }).catch(function (err) {
          var errBox = document.getElementById('auth-error-msg');
          errBox.textContent = err.message || 'Google sign-in failed';
          errBox.classList.remove('hidden');
        });
      } else if (action === 'sign-out') {
        clearDemoSession();
        if (firebaseState.auth && firebaseState.user) {
          firebaseState.auth.signOut().then(function () { showToast('Signed out', 'info'); });
        } else {
          updateAuthUI();
          if (typeof global.onOtiRoleGuard === 'function') {
            global.onOtiRoleGuard(null);
          }
          showToast('Signed out', 'info');
        }
      } else if (action === 'reset-demo') {
        try { window.localStorage.removeItem(STORAGE_KEY); } catch (err) {}
        projects = getDefaultProjects();
        appState.photoFilter = 'All';
        appState.docFilter = 'All';
        if (firebaseState.connected) seedProjectsToFirestore(true);
        renderAll();
        showToast('Demo data reset to default presentation state', 'info');
      } else if (action === 'trigger-pwa-install') {
        if (deferredInstallPrompt) {
          deferredInstallPrompt.prompt();
          deferredInstallPrompt.userChoice.then(function (choice) {
            if (choice && choice.outcome === 'accepted') {
              document.getElementById('pwa-install-prompt').classList.add('hidden');
              showToast('Installing Olive Tree Interiors App...', 'success');
            }
            deferredInstallPrompt = null;
          });
        } else {
          var isIosDevice = /iphone|ipad|ipod/i.test(navigator.userAgent);
          if (isIosDevice) {
            var iosHintEl = document.getElementById('pwa-ios-hint');
            if (iosHintEl) iosHintEl.classList.remove('hidden');
            showToast('Tap Share → Add to Home Screen in Safari to install.', 'info');
          } else {
            showToast('Tap your browser menu (⋮) → "Add to Home screen" or "Install app".', 'info');
          }
        }
      } else if (action === 'dismiss-pwa-install') {
        var pwaBanner = document.getElementById('pwa-install-prompt');
        if (pwaBanner) pwaBanner.classList.add('hidden');
      }
    });

    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredInstallPrompt = e;
      initMobileInstallPrompt();
    });

    window.addEventListener('appinstalled', function () {
      deferredInstallPrompt = null;
      var banner = document.getElementById('pwa-install-prompt');
      if (banner) banner.classList.add('hidden');
      showToast('Olive Tree Interiors App installed!', 'success');
    });

    updateThemeUI();
    updateNotificationBtnUI();
    initFirebaseIfConfigured();
    initMobileInstallPrompt();
  }

  function attachImageFallbacks() {
    var imgs = document.querySelectorAll('.site-photo-img');
    for (var i = 0; i < imgs.length; i++) {
      if (!imgs[i].dataset.fallbackBound) {
        imgs[i].dataset.fallbackBound = '1';
        imgs[i].addEventListener('error', function () {
          if (this.src !== FALLBACK_IMAGE_URI) {
            this.src = FALLBACK_IMAGE_URI;
          }
        });
      }
    }
  }

  global.OTI = {
    getProjects: function () { return projects; },
    setProjects: function (p) { projects = p; },
    getProfiles: function () { return profiles; },
    setProfiles: function (p) { profiles = p; },
    appState: appState,
    firebaseState: firebaseState,
    BUILD_STAGES: BUILD_STAGES,
    VERIFIED_PHOTOS: VERIFIED_PHOTOS,
    PHOTO_PRESETS: PHOTO_PRESETS,
    SITE_LEAD_AUTO_REPLIES: SITE_LEAD_AUTO_REPLIES,
    FALLBACK_IMAGE_URI: FALLBACK_IMAGE_URI,
    getSiteLeadReplyCursor: function () { return siteLeadReplyCursor++; },
    OWNER_DEMO_PIN: OWNER_DEMO_PIN,
    OWNER_EMAILS: OWNER_EMAILS,
    getDefaultProjects: getDefaultProjects,
    getDefaultProfiles: getDefaultProfiles,
    loadPersistedState: loadPersistedState,
    savePersistedState: savePersistedState,
    loadPersistedProfiles: loadPersistedProfiles,
    savePersistedProfiles: savePersistedProfiles,
    getCurrentProject: getCurrentProject,
    getSiteLead: getSiteLead,
    getContractTotals: getContractTotals,
    formatGBP: formatGBP,
    getNowTime24: getNowTime24,
    escapeHtml: escapeHtml,
    showToast: showToast,
    compressImageFile: compressImageFile,
    refreshProjectSelector: refreshProjectSelector,
    provisionFirebaseAuthUser: provisionFirebaseAuthUser,
    seedProjectsToFirestore: seedProjectsToFirestore,
    attachImageFallbacks: attachImageFallbacks,
    queueNotification: queueNotification,
    renderAll: renderAll,
    updateAuthUI: updateAuthUI,
    setDemoSession: setDemoSession,
    clearDemoSession: clearDemoSession,
    initSharedUI: initSharedUI
  };
})(window);
