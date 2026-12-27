export type VegType = "veg" | "egg" | "nonveg";
export type Diet = "veg" | "jain" | "egg" | "nonveg";

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface CatalogSnapshot {
  restaurants: Restaurant[];
  dishes: Dish[];
  cityCenters: Record<string, { lat: number; lng: number }>;
  cityByRestaurant: Record<string, string>;
  restaurantById: Record<string, Restaurant>;
  dishById: Record<string, Dish>;
}

export type ReasonCode =
  | "RESTAURANT_CLOSED"
  | "CITY_MISMATCH"
  | "CUISINE_MISMATCH"
  | "NAME_MISMATCH"
  | "DIET_MISMATCH"
  | "ALLERGEN_CONFLICT"
  | "ALLERGEN_DATA_UNKNOWN"
  | "BUDGET_EXCEEDED"
  | "ETA_EXCEEDED"
  | "SPICE_TOO_MILD"
  | "SPICE_TOO_HOT"
  | "RATING_TOO_LOW"
  | "DISH_NOT_FOUND"
  | "RESTAURANT_NOT_FOUND"
  | "RESTAURANT_MISMATCH"
  | "QUANTITY_INVALID";

export const REASON_MESSAGES: Record<string, string> = {
  RESTAURANT_CLOSED: "Restaurant is currently closed and cannot take orders.",
  CITY_MISMATCH: "Restaurant is not in the requested city.",
  CUISINE_MISMATCH: "Dish does not match the requested cuisine.",
  NAME_MISMATCH: "Dish name does not match the requested keywords.",
  DIET_MISMATCH: "Dish does not match the user's dietary preference.",
  ALLERGEN_CONFLICT: "Dish contains one of the user's allergens.",
  ALLERGEN_DATA_UNKNOWN: "Dish allergen data is incomplete; cannot guarantee it is safe.",
  BUDGET_EXCEEDED: "Dish exceeds the user's budget.",
  ETA_EXCEEDED: "Estimated delivery time exceeds the user's limit.",
  SPICE_TOO_MILD: "Dish is less spicy than requested.",
  SPICE_TOO_HOT: "Dish is spicier than requested.",
  RATING_TOO_LOW: "Dish or restaurant rating is below the requested minimum.",
};

export interface Constraints {
  city?: string;
  restaurantId?: string;
  cuisine?: string;
  query?: string;
  diet?: string;
  allergens?: string[];
  maxTotalPaise?: number;
  minSpice?: number;
  maxSpice?: number;
  minRating?: number;
  maxEtaMinutes?: number;
  openOnly?: boolean;
  limit?: number;
}

export interface FilteredDish extends Dish {
  price_paise: number;
  eta_minutes: number;
  restaurant_name: string;
  city: string;
  cuisine: string;
}

export interface FilterResult {
  candidates: FilteredDish[];
  evaluated: number;
  rejected: Record<string, number>;
  safe_count: number;
}

export interface PricedItem {
  dishId: string;
  name: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
  allergens: string[];
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  prep_minutes: number;
}

export interface PriceResult {
  restaurantId: string;
  restaurantName: string;
  restaurantCity: string;
  restaurantOpen: boolean;
  items: PricedItem[];
  totalPaise: number;
  etaMinutes: number;
  address: string;
  city: string;
}

export interface CartViolation {
  dishId: string;
  code: ReasonCode;
  message: string;
}

export interface CartValidationResult extends PriceResult {
  violations: CartViolation[];
}

export type Tier = "GREEN" | "YELLOW" | "RED" | "DENY";

export interface AuditEntry {
  ts: string;
  userId: string;
  action: string;
  tier: Tier;
  decision: "ALLOWED" | "BLOCKED" | "NEEDS_PERMISSION" | "DENIED" | "INFO";
  reasons?: string[];
  detail?: Record<string, unknown>;
}
